const express = require('express');
const cors = require('cors');
const axios = require('axios');
const zlib = require('zlib');
const { chromium } = require('playwright');
const { google } = require('googleapis');
const fs = require('fs');
const path = require('path');
const { Readable } = require('stream');

const app = express();
const PORT = process.env.PORT || 3000;
const APP_ACCESS_KEY = (process.env.APP_ACCESS_KEY || 'N81Guayaquil#2026').trim();

app.use(cors());
app.use(express.json({ limit: '50mb' }));

const CACHE_DIR = path.join(__dirname, 'cache_listas');
const EVIDENCIAS_DIR = path.join(__dirname, 'evidencias_dd');
if (!fs.existsSync(CACHE_DIR)) fs.mkdirSync(CACHE_DIR, { recursive: true });
if (!fs.existsSync(EVIDENCIAS_DIR)) fs.mkdirSync(EVIDENCIAS_DIR, { recursive: true });

// =========================================================================
// 1. SEGURIDAD Y PING RÁPIDO
// =========================================================================
app.get('/api/ping', (req, res) => {
  res.json({ ok: true, status: 'ready' });
});

app.post('/api/auth', (req, res) => {
  const { password = '' } = req.body || {};
  if (String(password).trim() === APP_ACCESS_KEY) {
    return res.json({ ok: true });
  }
  return res.status(401).json({ ok: false, error: 'Clave incorrecta' });
});

// =========================================================================
// 2. CONEXIÓN Y ORGANIZACIÓN EN GOOGLE DRIVE (CON COMPRESIÓN GZIP)
// =========================================================================
const ROOT_FOLDER_ID = (process.env.GOOGLE_FOLDER_ID || '1xXCGTgf5rreTagbDeixvQGBBibLZyDAR').trim();
const DB_FILENAME = 'base_datos_notaria81.json';
let driveClient = null;
const folderCache = new Map();

function getDriveClient() {
  if (driveClient) return driveClient;
  if (!process.env.GOOGLE_CREDENTIALS) return null;
  try {
    const credentials = JSON.parse(process.env.GOOGLE_CREDENTIALS);
    const auth = new google.auth.GoogleAuth({
      credentials,
      scopes: ['https://www.googleapis.com/auth/drive']
    });
    driveClient = google.drive({ version: 'v3', auth });
    return driveClient;
  } catch (err) {
    console.error('Error credenciales Drive:', err.message);
    return null;
  }
}

async function getOrCreateFolder(folderName, parentId) {
  const drive = getDriveClient();
  if (!drive || !folderName) return parentId;
  const cacheKey = `${parentId}::${folderName}`;
  if (folderCache.has(cacheKey)) return folderCache.get(cacheKey);

  const safeName = folderName.replace(/'/g, "\\'");
  const q = `name='${safeName}' and mimeType='application/vnd.google-apps.folder' and '${parentId}' in parents and trashed=false`;
  const res = await drive.files.list({ q, fields: 'files(id, name)', spaces: 'drive' });
  if (res.data.files && res.data.files.length > 0) {
    folderCache.set(cacheKey, res.data.files[0].id);
    return res.data.files[0].id;
  }

  const created = await drive.files.create({
    requestBody: { name: folderName, mimeType: 'application/vnd.google-apps.folder', parents: [parentId] },
    fields: 'id'
  });
  folderCache.set(cacheKey, created.data.id);
  return created.data.id;
}

async function uploadOrderedToDrive(buffer, fileName, mimeType, meta) {
  const drive = getDriveClient();
  if (!drive) return null;
  try {
    let currentParent = ROOT_FOLDER_ID;
    const levels = [meta.folderPeriodo, meta.folderLibro, meta.folderTramite, meta.folderPersona].filter(Boolean);
    for (const lvl of levels) {
      currentParent = await getOrCreateFolder(lvl, currentParent);
    }

    const safeFile = fileName.replace(/'/g, "\\'");
    const q = `name='${safeFile}' and '${currentParent}' in parents and trashed=false`;
    const existing = await drive.files.list({ q, fields: 'files(id)', spaces: 'drive' });

    if (existing.data.files && existing.data.files.length > 0) {
      const updated = await drive.files.update({
        fileId: existing.data.files[0].id,
        media: { mimeType, body: Readable.from(buffer) },
        fields: 'id, webViewLink'
      });
      return updated.data;
    }

    const created = await drive.files.create({
      requestBody: { name: fileName, parents: [currentParent] },
      media: { mimeType, body: Readable.from(buffer) },
      fields: 'id, webViewLink'
    });
    return created.data;
  } catch (err) {
    console.error(`Error subiendo ${fileName} a Drive:`, err.message);
    return null;
  }
}

async function readDatabaseFromDrive() {
  const drive = getDriveClient();
  if (!drive) return {};
  const q = `name='${DB_FILENAME}' and '${ROOT_FOLDER_ID}' in parents and trashed=false`;
  const res = await drive.files.list({ q, fields: 'files(id, name)', spaces: 'drive' });
  if (!res.data.files || res.data.files.length === 0) return {};
  const content = await drive.files.get({ fileId: res.data.files[0].id, alt: 'media' }, { responseType: 'json' });
  return content.data || {};
}

async function writeDatabaseToDrive(dataObj) {
  const drive = getDriveClient();
  if (!drive) return false;
  const q = `name='${DB_FILENAME}' and '${ROOT_FOLDER_ID}' in parents and trashed=false`;
  const res = await drive.files.list({ q, fields: 'files(id, name)', spaces: 'drive' });
  const jsonString = JSON.stringify(dataObj);

  if (res.data.files && res.data.files.length > 0) {
    await drive.files.update({
      fileId: res.data.files[0].id,
      media: { mimeType: 'application/json', body: Readable.from(Buffer.from(jsonString, 'utf-8')) }
    });
  } else {
    await drive.files.create({
      requestBody: { name: DB_FILENAME, parents: [ROOT_FOLDER_ID] },
      media: { mimeType: 'application/json', body: Readable.from(Buffer.from(jsonString, 'utf-8')) }
    });
  }
  return true;
}

app.get('/api/datos', async (req, res) => {
  try {
    const rawObj = await readDatabaseFromDrive();
    const jsonBuffer = Buffer.from(JSON.stringify(rawObj || {}), 'utf-8');
    const gzipped = zlib.gzipSync(jsonBuffer);
    res.json({ ok: true, gzipB64: gzipped.toString('base64') });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.post('/api/datos', async (req, res) => {
  try {
    const { datos, gzipB64 } = req.body || {};
    let finalObj = datos;
    if (gzipB64) {
      const unzipped = zlib.gunzipSync(Buffer.from(gzipB64, 'base64')).toString('utf-8');
      finalObj = JSON.parse(unzipped);
    }
    if (!finalObj || typeof finalObj !== 'object') {
      return res.status(400).json({ ok: false, error: 'Payload inválido' });
    }
    await writeDatabaseToDrive(finalObj);
    res.json({ ok: true, timestamp: new Date().toISOString() });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// =========================================================================
// 3. CONSULTAS EN PORTALES OFICIALES CON CAPTURA REAL SIN ALTERACIONES
// =========================================================================
let ofacMemoryCache = null;
let onuMemoryCache = null;

function launchBrowser() {
  return chromium.launch({
    headless: true,
    args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage', '--disable-gpu']
  });
}

function normalizeText(str) {
  return String(str || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toUpperCase()
    .replace(/[^A-Z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function sanitizeFileSegment(str) {
  return normalizeText(str).replace(/\s+/g, '_').slice(0, 55) || 'SIN_DATO';
}

function getEcuadorTimestamp() {
  const now = new Date();
  const fmt = new Intl.DateTimeFormat('es-EC', {
    timeZone: 'America/Guayaquil',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false
  });
  const parts = {};
  fmt.formatToParts(now).forEach((p) => { parts[p.type] = p.value; });
  return {
    fechaHora: `${parts.day}/${parts.month}/${parts.year} ${parts.hour}:${parts.minute}:${parts.second}`,
    stamp: `${parts.year}${parts.month}${parts.day}_${parts.hour}${parts.minute}${parts.second}`,
    anio: parts.year,
    mesNum: parts.month
  };
}

function buildEvidenceMeta(fuente, payload, ext = 'png') {
  const { nombre = '', cedula = '', anio = '', mes = '', libro = '', tramite = '' } = payload || {};
  const ts = getEcuadorTimestamp();
  const folderPeriodo = `${anio || ts.anio}_${sanitizeFileSegment(mes || ts.mesNum)}`;
  const folderLibro = libro ? `LIBRO_${sanitizeFileSegment(libro)}` : 'GENERAL';
  const folderTramite = tramite ? `TRAMITE_${sanitizeFileSegment(tramite)}` : 'CONSULTAS_DIRECTAS';
  const folderPersona = `${sanitizeFileSegment(cedula || 'SIN_ID')}_${sanitizeFileSegment(nombre)}`;

  const targetDir = path.join(EVIDENCIAS_DIR, folderPeriodo, folderLibro, folderTramite, folderPersona);
  fs.mkdirSync(targetDir, { recursive: true });
  const fileName = `${sanitizeFileSegment(fuente)}_${ts.stamp}.${ext}`;
  const fullPath = path.join(targetDir, fileName);
  const relPath = path.relative(__dirname, fullPath).replace(/\\/g, '/');

  return { fullPath, relPath, fileName, fechaHora: ts.fechaHora, folderPeriodo, folderLibro, folderTramite, folderPersona };
}

async function getCachedText(url, cacheFileName, maxAgeHours = 24) {
  const filePath = path.join(CACHE_DIR, cacheFileName);
  if (fs.existsSync(filePath)) {
    const stats = fs.statSync(filePath);
    const ageHours = (Date.now() - stats.mtimeMs) / (1000 * 60 * 60);
    if (ageHours < maxAgeHours && stats.size > 1024) return fs.readFileSync(filePath, 'utf-8');
  }
  const resp = await axios.get(url, {
    timeout: 30000,
    responseType: 'text',
    headers: { 'User-Agent': 'Mozilla/5.0 (Notaria81-PLA-Compliance/1.0)' }
  });
  fs.writeFileSync(filePath, resp.data, 'utf-8');
  return resp.data;
}

function splitNameTokens(nombre) {
  const clean = normalizeText(nombre);
  const stop = new Set(['DE', 'DEL', 'LA', 'LAS', 'LOS', 'Y', 'E', 'SA', 'SAS', 'CIA', 'LTDA']);
  const tokens = clean.split(' ').filter((t) => t.length >= 2 && !stop.has(t));
  return { clean, tokens };
}

function matchPersonNameInText(targetNombre, candidateText) {
  const { clean, tokens } = splitNameTokens(targetNombre);
  const candNorm = normalizeText(candidateText);
  if (!clean || !candNorm) return false;
  if (candNorm.includes(clean)) return true;
  if (tokens.length >= 2) {
    const matched = tokens.filter((tk) => candNorm.split(' ').includes(tk));
    if (matched.length >= Math.min(tokens.length, 3) && matched.length >= 2) return true;
  }
  return false;
}

async function consultarOfacReal(payload) {
  const { nombre = '' } = payload;
  const ev = buildEvidenceMeta('1_OFAC', payload, 'png');
  if (!ofacMemoryCache) {
    const csvText = await getCachedText('https://www.treasury.gov/ofac/downloads/sdn.csv', 'ofac_sdn.csv', 24);
    ofacMemoryCache = csvText.split(/\r?\n/).filter((l) => l.trim().length > 0);
  }
  let coincidencias = 0;
  for (const line of ofacMemoryCache) {
    if (matchPersonNameInText(nombre, line)) { coincidencias++; break; }
  }

  const browser = await launchBrowser();
  try {
    const page = await browser.newPage({ viewport: { width: 1366, height: 850 } });
    await page.goto('https://sanctionssearch.ofac.treas.gov/', { waitUntil: 'domcontentloaded', timeout: 25000 });
    const nameInput = page.locator('#ctl00_MainContent_txtLastName');
    if (await nameInput.isVisible({ timeout: 5000 }).catch(() => false)) {
      await nameInput.fill(normalizeText(nombre));
      await page.locator('#ctl00_MainContent_btnSearch').click();
      await page.waitForTimeout(2500);
    }
    const buffer = await page.screenshot({ path: ev.fullPath, fullPage: true });
    const driveInfo = await uploadOrderedToDrive(buffer, ev.fileName, 'image/png', ev);
    return {
      ok: true, fuente: 'OFAC (US Treasury)', coincidencia: coincidencias > 0,
      resumen: coincidencias > 0 ? 'Coincidencia detectada en lista SDN OFAC' : 'Sin resultados en portal OFAC',
      imagenBase64: buffer.toString('base64'), rutaArchivo: driveInfo ? driveInfo.webViewLink : ev.relPath, fechaConsulta: ev.fechaHora
    };
  } finally { await browser.close(); }
}

async function consultarInterpolReal(payload) {
  const { nombre = '' } = payload;
  const ev = buildEvidenceMeta('2_INTERPOL', payload, 'png');
  const parts = normalizeText(nombre).split(' ').filter(Boolean);
  const forename = parts.length >= 3 ? parts.slice(0, 2).join(' ') : (parts.length === 2 ? parts[0] : '');
  const surname = parts.length >= 3 ? parts.slice(2).join(' ') : (parts.length === 2 ? parts[1] : (parts[0] || ''));

  let total = 0;
  try {
    const url = `https://ws-public.interpol.int/notices/v1/red?forename=${encodeURIComponent(forename)}&name=${encodeURIComponent(surname)}&resultPerPage=5`;
    const resp = await axios.get(url, { timeout: 10000, headers: { 'Accept': 'application/json' } });
    total = resp.data?.total || 0;
  } catch (_) {}

  const browser = await launchBrowser();
  try {
    const page = await browser.newPage({ viewport: { width: 1366, height: 850 } });
    await page.goto('https://www.interpol.int/es/Como-trabajamos/Notificaciones/Notificaciones-rojas/Ver-las-notificaciones-rojas', {
      waitUntil: 'domcontentloaded', timeout: 25000
    });
    await page.waitForTimeout(1500);
    const inpName = page.locator('#name');
    const inpForename = page.locator('#forename');
    if (await inpName.isVisible({ timeout: 4000 }).catch(() => false)) {
      await inpName.fill(surname);
      if (await inpForename.isVisible().catch(() => false)) await inpForename.fill(forename);
      const submitBtn = page.locator('#submit');
      if (await submitBtn.isVisible().catch(() => false)) await submitBtn.click();
      await page.waitForTimeout(2500);
    }
    const buffer = await page.screenshot({ path: ev.fullPath, fullPage: true });
    const driveInfo = await uploadOrderedToDrive(buffer, ev.fileName, 'image/png', ev);
    return {
      ok: true, fuente: 'INTERPOL (Notificaciones Rojas)', coincidencia: total > 0,
      resumen: total > 0 ? `Coincidencia INTERPOL (${total} notificación roja)` : '0 resultados en INTERPOL',
      imagenBase64: buffer.toString('base64'), rutaArchivo: driveInfo ? driveInfo.webViewLink : ev.relPath, fechaConsulta: ev.fechaHora
    };
  } finally { await browser.close(); }
}

async function consultarUafeOnuReal(payload) {
  const { nombre = '' } = payload;
  const ev = buildEvidenceMeta('3_UAFE_ONU', payload, 'png');
  if (!onuMemoryCache) {
    onuMemoryCache = await getCachedText('https://scsanctions.un.org/resources/xml/sp/consolidated.xml', 'onu_consolidated.xml', 24);
  }
  const coincidencia = matchPersonNameInText(nombre, onuMemoryCache);

  const browser = await launchBrowser();
  try {
    const page = await browser.newPage({ viewport: { width: 1366, height: 850 } });
    await page.goto('https://main.un.org/securitycouncil/es/content/un-sc-consolidated-list', {
      waitUntil: 'domcontentloaded', timeout: 25000
    });
    const searchBox = page.locator('input[type="search"], input[name="keys"], #edit-keys').first();
    if (await searchBox.isVisible({ timeout: 4000 }).catch(() => false)) {
      await searchBox.fill(normalizeText(nombre));
      await searchBox.press('Enter');
      await page.waitForTimeout(2500);
    }
    const buffer = await page.screenshot({ path: ev.fullPath, fullPage: true });
    const driveInfo = await uploadOrderedToDrive(buffer, ev.fileName, 'image/png', ev);
    return {
      ok: true, fuente: 'UAFE / ONU (Lista Consolidada)', coincidencia,
      resumen: coincidencia ? 'Coincidencia en Lista Consolidada ONU/UAFE' : 'Sin resultados en Lista ONU-UAFE',
      imagenBase64: buffer.toString('base64'), rutaArchivo: driveInfo ? driveInfo.webViewLink : ev.relPath, fechaConsulta: ev.fechaHora
    };
  } finally { await browser.close(); }
}

async function consultarFiscaliaReal(payload) {
  const { nombre = '', cedula = '' } = payload;
  const ev = buildEvidenceMeta('4_FISCALIA', payload, 'png');
  const queryTerm = /^\d{10,13}$/.test(String(cedula).trim()) ? String(cedula).trim() : normalizeText(nombre);

  const browser = await launchBrowser();
  try {
    const page = await browser.newPage({ viewport: { width: 1366, height: 900 } });
    await page.goto('https://www.fiscalia.gob.ec/consulta-de-noticias-del-delito/', {
      waitUntil: 'domcontentloaded', timeout: 25000
    });
    await page.waitForTimeout(2000);

    for (const frame of [page.mainFrame(), ...page.frames()]) {
      try {
        const inputs = frame.locator('input[type="text"], input[type="search"], input:not([type])');
        const count = await inputs.count();
        let filled = false;
        for (let i = 0; i < count; i++) {
          const inp = inputs.nth(i);
          if (await inp.isVisible()) {
            await inp.fill(queryTerm);
            await inp.press('Enter').catch(() => {});
            const btn = frame.locator('button:has-text("Buscar"), input[type="submit"], button[type="submit"]').first();
            if (await btn.isVisible().catch(() => false)) await btn.click().catch(() => {});
            filled = true;
            break;
          }
        }
        if (filled) break;
      } catch (_) {}
    }

    await page.waitForTimeout(3500);
    let bodyText = '';
    for (const frame of page.frames()) {
      try { bodyText += ' ' + (await frame.evaluate(() => document.body ? document.body.innerText : '')); } catch (_) {}
    }
    const normBody = normalizeText(bodyText);
    const sinRegistros = /NO SE ENCONTRARON|NO REGISTRA|SIN RESULTADOS|0 REGISTROS/.test(normBody);
    const conResultados = /NOTICIA DEL DELITO|FISCALIA PROVINCIAL|ESTADO PROCESAL/.test(normBody) && !sinRegistros;

    const buffer = await page.screenshot({ path: ev.fullPath, fullPage: true });
    const driveInfo = await uploadOrderedToDrive(buffer, ev.fileName, 'image/png', ev);
    return {
      ok: true, fuente: 'FISCALÍA GENERAL DEL ESTADO', coincidencia: conResultados,
      resumen: conResultados ? `Noticias del delito detectadas en Fiscalía (${queryTerm})` : `Sin noticias del delito en Fiscalía (${queryTerm})`,
      imagenBase64: buffer.toString('base64'), rutaArchivo: driveInfo ? driveInfo.webViewLink : ev.relPath, fechaConsulta: ev.fechaHora
    };
  } finally { await browser.close(); }
}

async function consultarFuncionJudicialReal(payload) {
  const { nombre = '', cedula = '' } = payload;
  const ev = buildEvidenceMeta('5_FUNCION_JUDICIAL', payload, 'png');
  const hasCedula = /^\d{10,13}$/.test(String(cedula).trim());
  const queryTerm = hasCedula ? String(cedula).trim() : normalizeText(nombre);

  const browser = await launchBrowser();
  try {
    const page = await browser.newPage({ viewport: { width: 1366, height: 900 } });
    await page.goto('https://procesosjudiciales.funcionjudicial.gob.ec/busqueda-filtros', {
      waitUntil: 'domcontentloaded', timeout: 25000
    });
    await page.waitForTimeout(2200);

    try {
      const allInputs = page.locator('input:visible');
      const count = await allInputs.count();
      for (let i = 0; i < count; i++) {
        const inp = allInputs.nth(i);
        const ph = normalizeText((await inp.getAttribute('placeholder')) || '');
        const fc = normalizeText((await inp.getAttribute('formcontrolname')) || '');
        const aria = normalizeText((await inp.getAttribute('aria-label')) || '');
        const meta = `${ph} ${fc} ${aria}`;

        if (hasCedula && /CEDULA|IDENTIFICACION|RUC|DOCUMENTO/.test(meta)) {
          await inp.fill(queryTerm); break;
        } else if (!hasCedula && /DEMANDADO|PROCESADO|APELLIDO|NOMBRE/.test(meta)) {
          await inp.fill(queryTerm); break;
        }
      }
      const btnBuscar = page.locator('button:has-text("Buscar"), button[type="submit"]').first();
      if (await btnBuscar.isVisible().catch(() => false)) await btnBuscar.click();
    } catch (_) {}

    await page.waitForTimeout(4500);
    const pageText = normalizeText(await page.evaluate(() => document.body ? document.body.innerText : ''));
    const sinCausas = /NO SE ENCONTRARON|NO EXISTEN REGISTROS|0 REGISTROS|SIN RESULTADOS/.test(pageText);
    const conCausas = /PENAL|SENTENCIA|JUICIO|DELITO|PROCESO/.test(pageText) && !sinCausas;

    const buffer = await page.screenshot({ path: ev.fullPath, fullPage: true });
    const driveInfo = await uploadOrderedToDrive(buffer, ev.fileName, 'image/png', ev);
    return {
      ok: true, fuente: 'FUNCIÓN JUDICIAL (eSATJE)', coincidencia: conCausas,
      resumen: conCausas ? `Procesos judiciales detectados en eSATJE (${queryTerm})` : `Sin procesos judiciales en eSATJE (${queryTerm})`,
      imagenBase64: buffer.toString('base64'), rutaArchivo: driveInfo ? driveInfo.webViewLink : ev.relPath, fechaConsulta: ev.fechaHora
    };
  } finally { await browser.close(); }
}

app.post('/api/consultar/ofac', async (req, res) => {
  try { res.json(await consultarOfacReal(req.body || {})); } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});
app.post('/api/consultar/interpol', async (req, res) => {
  try { res.json(await consultarInterpolReal(req.body || {})); } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});
app.post('/api/consultar/uafe', async (req, res) => {
  try { res.json(await consultarUafeOnuReal(req.body || {})); } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});
app.post('/api/consultar/fiscalia', async (req, res) => {
  try { res.json(await consultarFiscaliaReal(req.body || {})); } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});
app.post('/api/consultar/sentenciados', async (req, res) => {
  try { res.json(await consultarFuncionJudicialReal(req.body || {})); } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});

// =========================================================================
// 4. ANÁLISIS DE RIESGO PLA/FT, PROCESOS, PEP Y DICTAMEN ROS (UAFE)
// =========================================================================
function escapeHtml(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  }[c]));
}

function analizarCumplimientoPersona({ nombre = '', cedula = '', tramite = '', tipoActo = '', cuantia = 0, esPep = false, origenFondos = '', resultados = {} }) {
  let puntaje = 10;
  const factores = [];

  const listasInternacionales = ['OFAC', 'INTERPOL', 'UAFE'].filter((k) => resultados[k]?.coincidencia);
  const procesosLocales = ['FISCALIA', 'SENTENCIADOS'].filter((k) => resultados[k]?.coincidencia);
  const tieneProcesos = procesosLocales.length > 0;
  const tieneListas = listasInternacionales.length > 0;

  // Detección de indicios de cargo público / PEP en nombre o resultados
  const pepIndicador = !!esPep || /MINISTERIO|MUNICIPIO|GAD|PREFECTURA|ASAMBLEA|CORTE|CONSEJO DE LA JUDICATURA|CONTRALORIA|FISCALIA|GOBERNACION/i.test(nombre);

  if (tieneListas) {
    puntaje += 80;
    factores.push(`Coincidencia en listas restrictivas internacionales (${listasInternacionales.join(', ')}) (+80 pts)`);
  }

  if (tieneProcesos) {
    puntaje += 55;
    factores.push(`Registros/procesos detectados en ${procesosLocales.join(' y ')} (+55 pts)`);
  }

  if (!tieneListas && !tieneProcesos) {
    factores.push('0 coincidencias en OFAC, INTERPOL, ONU/UAFE, Fiscalía y Función Judicial (+0 pts)');
  }

  if (pepIndicador) {
    puntaje += 35;
    factores.push('Compareciente catalogado o vinculado como PEP (Debida Diligencia Ampliada) (+35 pts)');
  }

  const monto = Number(cuantia) || 0;
  if (monto >= 50000) {
    puntaje += 20;
    factores.push(`Cuantía elevada: USD ${monto.toLocaleString('es-EC')} (+20 pts)`);
  } else if (monto >= 10000) {
    puntaje += 10;
    factores.push(`Cuantía umbral RESU UAFE (≥ USD 10.000): USD ${monto.toLocaleString('es-EC')} (+10 pts)`);
  } else {
    factores.push(`Cuantía ordinaria: USD ${monto.toLocaleString('es-EC')} (+0 pts)`);
  }

  if (/COMPRAVENTA|FIDEICOMISO|CONSTITUCION|PODER|DONACION/i.test(tipoActo)) {
    puntaje += 5;
    factores.push(`Acto notarial evaluado: ${tipoActo} (+5 pts)`);
  }

  const origenInjustificado = !origenFondos || /NO JUSTIFICA|DESCONOCID|SIN RESPALDO|EFECTIVO SIN ORIGEN/i.test(origenFondos);
  if (origenInjustificado && monto >= 10000) {
    puntaje += 25;
    factores.push('Origen lícito de fondos no justificado en operación ≥ USD 10.000 (+25 pts)');
  }

  puntaje = Math.min(puntaje, 100);

  let nivel = 'BAJO';
  let color = '#047857';
  let bg = '#ECFDF5';
  let recomendacion = 'Debida Diligencia Estándar aprobada. Sin alertas de riesgo.';

  if (puntaje >= 60) {
    nivel = 'ALTO';
    color = '#B91C1C';
    bg = '#FEF2F2';
    recomendacion = 'REQUIERE DEBIDA DILIGENCIA AMPLIADA Y EVALUACIÓN INMEDIATA DE REPORTE ROS EN SISLA UAFE.';
  } else if (puntaje >= 30) {
    nivel = 'MEDIO';
    color = '#B45309';
    bg = '#FFFBEB';
    recomendacion = 'Aplicar Debida Diligencia Reforzada, documentar respaldo financiero y monitorear operación.';
  }

  const requiereRos = tieneListas || tieneProcesos || (pepIndicador && monto >= 50000) || (origenInjustificado && monto >= 10000);
  const motivoRos = requiereRos
    ? `Se recomienda generar Reporte de Operaciones Inusuales e Injustificadas (ROS) en el portal SISLA de la UAFE dentro de los 4 días hábiles siguientes, debido a: ${factores.filter(f => !f.includes('+0 pts')).join('; ')}.`
    : 'No se configuran causales de reporte ROS.';

  const datosRos = requiereRos
    ? `Sujeto: ${nombre} | ID: ${cedula || 'N/A'} | Trámite: ${tramite || 'N/A'} | Acto: ${tipoActo} | Cuantía: USD ${monto.toLocaleString('es-EC')} | PEP: ${pepIndicador ? 'SÍ' : 'NO'} | Alertas: ${[...listasInternacionales, ...procesosLocales].join(', ') || 'Inusualidad financiera'}`
    : '';

  return {
    puntaje,
    nivel,
    color,
    bg,
    factores,
    recomendacion,
    tieneProcesos,
    tieneListas,
    esPep: pepIndicador,
    requiereRos,
    motivoRos,
    datosRos
  };
}

// =========================================================================
// 5. GENERACIÓN DE PDF POR CLIENTE CON CAPTURAS ORIGINALES Y DATOS UAFE/ROS
// =========================================================================
async function generarPdfConsolidado(payload, resultados) {
  const {
    nombre = '',
    cedula = '',
    tramite = '',
    libro = '',
    tipoActo = 'Acto Notarial',
    cuantia = 0,
    esPep = false,
    origenFondos = 'Ahorros / Actividad económica lícita',
    beneficiarioFinal = 'El mismo compareciente'
  } = payload;

  const evPdf = buildEvidenceMeta('0_EXPEDIENTE_DD', payload, 'pdf');
  const riesgo = analizarCumplimientoPersona({ nombre, cedula, tramite, tipoActo, cuantia, esPep, origenFondos, resultados });
  const listaFuentes = Object.entries(resultados || {});

  const browser = await launchBrowser();
  try {
    const page = await browser.newPage();
    const capturasHtml = listaFuentes
      .filter(([, data]) => data && data.imagenBase64)
      .map(([key, data], idx) => `
        <div class="page-break">
          <div class="anexo-header">
            <strong>EVIDENCIA ${idx + 1}: CAPTURA ORIGINAL — ${escapeHtml(data.fuente || key)}</strong>
            <span>Consultado: ${escapeHtml(data.fechaConsulta || evPdf.fechaHora)}</span>
          </div>
          <div class="img-box">
            <img src="data:image/png;base64,${data.imagenBase64}" />
          </div>
        </div>
      `).join('');

    const htmlPdf = `<!doctype html>
    <html lang="es">
    <head>
      <meta charset="utf-8">
      <style>
        @page { size: A4; margin: 12mm; }
        body { font-family: Arial, Helvetica, sans-serif; color: #111827; margin: 0; font-size: 11.5px; }
        .top-bar { background: #0F4C81; color: #FFF; padding: 14px 18px; border-radius: 6px; margin-bottom: 14px; }
        .top-bar h1 { margin: 0; font-size: 15.5px; }
        .top-bar p { margin: 4px 0 0; font-size: 11px; opacity: 0.9; }
        .section-title { font-size: 12px; font-weight: 700; color: #0F4C81; border-bottom: 2px solid #0F4C81; padding-bottom: 3px; margin: 13px 0 8px; text-transform: uppercase; }
        .info-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 7px; background: #F8FAFC; border: 1px solid #CBD5E1; padding: 10px; border-radius: 6px; }
        .risk-card { background: ${riesgo.bg}; border: 2px solid ${riesgo.color}; border-radius: 6px; padding: 11px; margin-top: 8px; }
        .risk-badge { font-size: 14.5px; font-weight: 700; color: ${riesgo.color}; margin-bottom: 5px; }
        .ros-card { background: ${riesgo.requiereRos ? '#FEF2F2' : '#F8FAFC'}; border: 1.5px solid ${riesgo.requiereRos ? '#DC2626' : '#94A3B8'}; border-radius: 6px; padding: 10px; margin-top: 8px; }
        table { width: 100%; border-collapse: collapse; margin-top: 6px; font-size: 11px; }
        th, td { border: 1px solid #CBD5E1; padding: 6px 8px; text-align: left; }
        th { background: #E2E8F0; }
        .ok-txt { color: #047857; font-weight: 700; }
        .alert-txt { color: #B91C1C; font-weight: 700; }
        .page-break { page-break-before: always; }
        .anexo-header { background: #0F4C81; color: #FFF; padding: 7px 10px; border-radius: 4px; display: flex; justify-content: space-between; font-size: 11px; margin-bottom: 6px; }
        .img-box { border: 1px solid #94A3B8; padding: 2px; background: #FFF; text-align: center; }
        .img-box img { max-width: 100%; max-height: 242mm; object-fit: contain; }
        .firmas { display: grid; grid-template-columns: 1fr 1fr; gap: 30px; margin-top: 28px; text-align: center; }
        .linea-firma { border-top: 1px solid #334155; padding-top: 5px; font-size: 10.5px; }
      </style>
    </head>
    <body>
      <div class="top-bar">
        <h1>EXPEDIENTE DE DEBIDA DILIGENCIA Y EVALUACIÓN DE RIESGO PLA/FT — UAFE</h1>
        <p>Notaría Octogésima Primera (81) del Cantón Guayaquil — Fecha: ${escapeHtml(evPdf.fechaHora)}</p>
      </div>

      <div class="section-title">1. Datos del Trámite y Declaración UAFE</div>
      <div class="info-grid">
        <div><strong>Compareciente:</strong> ${escapeHtml(nombre)}</div>
        <div><strong>Identificación:</strong> ${escapeHtml(cedula || 'No registrada')}</div>
        <div><strong>N° Protocolo / Libro:</strong> ${escapeHtml(tramite || 'N/A')} (${escapeHtml(libro || 'PRO')})</div>
        <div><strong>Acto Notarial:</strong> ${escapeHtml(tipoActo)}</div>
        <div><strong>Avalúo / Cuantía:</strong> USD ${Number(cuantia || 0).toLocaleString('es-EC')}</div>
        <div><strong>Condición PEP:</strong> ${riesgo.esPep ? 'SÍ (Persona Expuesta Políticamente)' : 'NO'}</div>
        <div><strong>Origen Lícito Fondos:</strong> ${escapeHtml(origenFondos)}</div>
        <div><strong>Beneficiario Final:</strong> ${escapeHtml(beneficiarioFinal)}</div>
      </div>

      <div class="section-title">2. Evaluación de Riesgo, Procesos y Dictamen ROS</div>
      <div class="risk-card">
        <div class="risk-badge">NIVEL DE RIESGO: ${riesgo.nivel} (${riesgo.puntaje} / 100 pts)</div>
        <p style="margin:4px 0;"><strong>Procesos Judiciales / Fiscalía:</strong> ${riesgo.tieneProcesos ? 'CON REGISTROS DETECTADOS' : 'SIN PROCESOS REGISTRADOS'}</p>
        <p style="margin:4px 0;"><strong>Dictamen Cumplimiento:</strong> ${escapeHtml(riesgo.recomendacion)}</p>
        <ul style="margin:4px 0 0 16px;padding:0;">
          ${riesgo.factores.map((f) => `<li>${escapeHtml(f)}</li>`).join('')}
        </ul>
      </div>

      <div class="ros-card">
        <strong>Evaluación Reporte ROS (SISLA UAFE):</strong> ${riesgo.requiereRos ? '<span class="alert-txt">APLICA REPORTE ROS</span>' : '<span class="ok-txt">NO APLICA ROS</span>'}
        <p style="margin:4px 0 0;">${escapeHtml(riesgo.motivoRos)}</p>
        ${riesgo.datosRos ? `<p style="margin:6px 0 0;font-family:monospace;font-size:10px;background:#FFF;padding:5px;border:1px solid #FCA5A5;">${escapeHtml(riesgo.datosRos)}</p>` : ''}
      </div>

      <div class="section-title">3. Resumen de Verificación en Portales Oficiales (Anexos con Capturas)</div>
      <table>
        <thead><tr><th>Fuente Oficial</th><th>Resultado</th><th>Detalle</th><th>Fecha/Hora</th></tr></thead>
        <tbody>
          ${listaFuentes.map(([key, data]) => `
            <tr>
              <td><strong>${escapeHtml(data?.fuente || key)}</strong></td>
              <td class="${data?.coincidencia ? 'alert-txt' : 'ok-txt'}">${data?.coincidencia ? 'CON COINCIDENCIA' : 'SIN RESULTADOS'}</td>
              <td>${escapeHtml(data?.resumen || data?.error || 'Verificado')}</td>
              <td>${escapeHtml(data?.fechaConsulta || evPdf.fechaHora)}</td>
            </tr>
          `).join('')}
        </tbody>
      </table>

      <div class="firmas">
        <div class="linea-firma"><strong>OFICIAL DE CUMPLIMIENTO PLA/FT</strong><br>Notaría 81 de Guayaquil</div>
        <div class="linea-firma"><strong>NOTARIO(A) OCTOGÉSIMO PRIMERO</strong><br>Cantón Guayaquil</div>
      </div>

      ${capturasHtml}
    </body>
    </html>`;

    await page.setContent(htmlPdf, { waitUntil: 'networkidle' });
    const pdfBuffer = await page.pdf({ format: 'A4', printBackground: true });
    fs.writeFileSync(evPdf.fullPath, pdfBuffer);
    const driveInfo = await uploadOrderedToDrive(pdfBuffer, evPdf.fileName, 'application/pdf', evPdf);

    return {
      ok: true,
      fileName: evPdf.fileName,
      pdfBase64: pdfBuffer.toString('base64'),
      rutaArchivo: driveInfo ? driveInfo.webViewLink : evPdf.relPath,
      riesgo
    };
  } finally {
    await browser.close();
  }
}

app.post('/api/generar-pdf-dd', async (req, res) => {
  try {
    const payload = req.body || {};
    const pdfData = await generarPdfConsolidado(payload, payload.resultados || {});
    res.json(pdfData);
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.post('/api/consultar/todas', async (req, res) => {
  const payload = req.body || {};
  const tareas = [
    ['OFAC', consultarOfacReal(payload)],
    ['INTERPOL', consultarInterpolReal(payload)],
    ['UAFE', consultarUafeOnuReal(payload)],
    ['FISCALIA', consultarFiscaliaReal(payload)],
    ['SENTENCIADOS', consultarFuncionJudicialReal(payload)]
  ];

  const settled = await Promise.allSettled(tareas.map(([, p]) => p));
  const resultados = {};

  settled.forEach((item, idx) => {
    const key = tareas[idx][0];
    if (item.status === 'fulfilled') {
      resultados[key] = item.value;
    } else {
      resultados[key] = {
        ok: false, fuente: key, coincidencia: false,
        error: item.reason?.message || 'Tiempo agotado en portal externo'
      };
    }
  });

  const analisis = analizarCumplimientoPersona({
    nombre: payload.nombre,
    cedula: payload.cedula,
    tramite: payload.tramite,
    tipoActo: payload.tipoActo,
    cuantia: payload.cuantia,
    esPep: payload.esPep,
    origenFondos: payload.origenFondos,
    resultados
  });

  let pdfConsolidado = null;
  try {
    pdfConsolidado = await generarPdfConsolidado(payload, resultados);
  } catch (e) {
    console.error('Error PDF consolidado:', e.message);
  }

  res.json({ ok: true, resultados, analisis, pdfConsolidado });
});

app.listen(PORT, () => {
  console.log(`SERVIDOR PLA/FT NOTARÍA 81 ACTIVO | Puerto: ${PORT} | Drive: ${ROOT_FOLDER_ID}`);
});
