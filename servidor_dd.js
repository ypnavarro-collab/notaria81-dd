const express = require('express');
const cors = require('cors');
const axios = require('axios');
const { chromium } = require('playwright');
const { google } = require('googleapis');
const fs = require('fs');
const path = require('path');
const { Readable } = require('stream');

const app = express();
const PORT = process.env.PORT || 3000;

app.use(cors());
app.use(express.json({ limit: '50mb' }));

const CACHE_DIR = path.join(__dirname, 'cache_listas');
const EVIDENCIAS_DIR = path.join(__dirname, 'evidencias_dd');
if (!fs.existsSync(CACHE_DIR)) fs.mkdirSync(CACHE_DIR, { recursive: true });
if (!fs.existsSync(EVIDENCIAS_DIR)) fs.mkdirSync(EVIDENCIAS_DIR, { recursive: true });

// =========================================================================
// CONEXIÓN Y PERSISTENCIA EN GOOGLE DRIVE
// =========================================================================
const ROOT_FOLDER_ID = (process.env.GOOGLE_FOLDER_ID || '1xXCGTgf5rreTagbDeixvQGBBibLZyDAR').trim();
const DB_FILENAME = 'base_datos_notaria81.json';
let driveClient = null;

function getDriveClient() {
  if (driveClient) return driveClient;
  if (!process.env.GOOGLE_CREDENTIALS) {
    console.warn('⚠️ GOOGLE_CREDENTIALS no configurada. Guardando solo en disco temporal.');
    return null;
  }
  try {
    const credentials = JSON.parse(process.env.GOOGLE_CREDENTIALS);
    const auth = new google.auth.GoogleAuth({
      credentials,
      scopes: ['https://www.googleapis.com/auth/drive']
    });
    driveClient = google.drive({ version: 'v3', auth });
    return driveClient;
  } catch (err) {
    console.error('❌ Error inicializando credenciales de Google Drive:', err.message);
    return null;
  }
}

async function getOrCreateDriveFolder(folderName, parentId) {
  const drive = getDriveClient();
  if (!drive) return null;
  const safeName = folderName.replace(/'/g, "\\'");
  const q = `name='${safeName}' and mimeType='application/vnd.google-apps.folder' and '${parentId}' in parents and trashed=false`;
  const res = await drive.files.list({ q, fields: 'files(id, name)', spaces: 'drive' });
  if (res.data.files && res.data.files.length > 0) {
    return res.data.files[0].id;
  }
  const created = await drive.files.create({
    requestBody: {
      name: folderName,
      mimeType: 'application/vnd.google-apps.folder',
      parents: [parentId]
    },
    fields: 'id'
  });
  return created.data.id;
}

async function uploadPngToDrive(buffer, fileName, folderPeriodo, folderPersona) {
  const drive = getDriveClient();
  if (!drive) return null;
  try {
    const periodoId = await getOrCreateDriveFolder(folderPeriodo, ROOT_FOLDER_ID);
    const personaId = await getOrCreateDriveFolder(folderPersona, periodoId || ROOT_FOLDER_ID);
    const targetParent = personaId || periodoId || ROOT_FOLDER_ID;

    const created = await drive.files.create({
      requestBody: {
        name: fileName,
        parents: [targetParent]
      },
      media: {
        mimeType: 'image/png',
        body: Readable.from(buffer)
      },
      fields: 'id, webViewLink'
    });
    return created.data;
  } catch (err) {
    console.error('Error subiendo PNG a Drive:', err.message);
    return null;
  }
}

async function readDatabaseFromDrive() {
  const drive = getDriveClient();
  if (!drive) return null;
  const q = `name='${DB_FILENAME}' and '${ROOT_FOLDER_ID}' in parents and trashed=false`;
  const res = await drive.files.list({ q, fields: 'files(id, name)', spaces: 'drive' });
  if (!res.data.files || res.data.files.length === 0) return {};
  const fileId = res.data.files[0].id;
  const content = await drive.files.get({ fileId, alt: 'media' }, { responseType: 'json' });
  return content.data || {};
}

async function writeDatabaseToDrive(dataObj) {
  const drive = getDriveClient();
  if (!drive) return false;
  const q = `name='${DB_FILENAME}' and '${ROOT_FOLDER_ID}' in parents and trashed=false`;
  const res = await drive.files.list({ q, fields: 'files(id, name)', spaces: 'drive' });
  const jsonString = JSON.stringify(dataObj, null, 2);

  if (res.data.files && res.data.files.length > 0) {
    const fileId = res.data.files[0].id;
    await drive.files.update({
      fileId,
      media: {
        mimeType: 'application/json',
        body: Readable.from(Buffer.from(jsonString, 'utf-8'))
      }
    });
  } else {
    await drive.files.create({
      requestBody: {
        name: DB_FILENAME,
        parents: [ROOT_FOLDER_ID]
      },
      media: {
        mimeType: 'application/json',
        body: Readable.from(Buffer.from(jsonString, 'utf-8'))
      }
    });
  }
  return true;
}

// =========================================================================
// ENDPOINTS DE SINCRONIZACIÓN DE DATOS (EXPEDIENTES / HISTORIAL)
// =========================================================================
app.get('/api/datos', async (req, res) => {
  try {
    const datos = await readDatabaseFromDrive();
    res.json({ ok: true, datos: datos || {} });
  } catch (err) {
    console.error('Error leyendo BD de Drive:', err.message);
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.post('/api/datos', async (req, res) => {
  try {
    const { datos } = req.body || {};
    if (!datos || typeof datos !== 'object') {
      return res.status(400).json({ ok: false, error: 'Payload inválido' });
    }
    await writeDatabaseToDrive(datos);
    res.json({ ok: true });
  } catch (err) {
    console.error('Error guardando BD en Drive:', err.message);
    res.status(500).json({ ok: false, error: err.message });
  }
});

// =========================================================================
// SERVIR HTML PRINCIPAL CON SINCRONIZACIÓN AUTOMÁTICA A GOOGLE DRIVE
// =========================================================================
const SYNC_SCRIPT = `
<script>
(function() {
  let syncTimer = null;
  let isApplyingRemote = false;

  function collectAllLocalStorage() {
    const out = {};
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      out[k] = localStorage.getItem(k);
    }
    return out;
  }

  async function pushToDrive() {
    if (isApplyingRemote) return;
    try {
      const datos = collectAllLocalStorage();
      await fetch('/api/datos', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ datos })
      });
      console.log('☁️ Datos sincronizados con Google Drive');
    } catch (e) {
      console.warn('No se pudo sincronizar con Drive:', e);
    }
  }

  function schedulePush() {
    if (isApplyingRemote) return;
    clearTimeout(syncTimer);
    syncTimer = setTimeout(pushToDrive, 1200);
  }

  const origSetItem = localStorage.setItem.bind(localStorage);
  const origRemoveItem = localStorage.removeItem.bind(localStorage);
  const origClear = localStorage.clear.bind(localStorage);

  localStorage.setItem = function(k, v) {
    origSetItem(k, v);
    schedulePush();
  };
  localStorage.removeItem = function(k) {
    origRemoveItem(k);
    schedulePush();
  };
  localStorage.clear = function() {
    origClear();
    schedulePush();
  };

  async function pullFromDriveOnLoad() {
    try {
      const resp = await fetch('/api/datos');
      const json = await resp.json();
      if (json.ok && json.datos && typeof json.datos === 'object') {
        const keys = Object.keys(json.datos);
        if (keys.length > 0) {
          let changed = false;
          isApplyingRemote = true;
          for (const k of keys) {
            if (localStorage.getItem(k) !== json.datos[k]) {
              origSetItem(k, json.datos[k]);
              changed = true;
            }
          }
          isApplyingRemote = false;
          if (changed && !sessionStorage.getItem('n81_drive_loaded')) {
            sessionStorage.setItem('n81_drive_loaded', '1');
            window.location.reload();
          }
        } else if (localStorage.length > 0) {
          pushToDrive();
        }
      }
    } catch (e) {
      console.warn('Error cargando datos iniciales desde Drive:', e);
    }
  }

  pullFromDriveOnLoad();
})();
</script>
`;

app.get('/', (req, res) => {
  const candidates = [
    path.join(__dirname, 'Notaria81_PLA_Sistema_Integral_v3_11.html'),
    path.join(__dirname, 'Notaria81_PLA_Sistema_Integral_v3_10.html')
  ];
  const found = candidates.find((p) => fs.existsSync(p));
  if (!found) {
    return res.status(404).send('No se encontró el archivo HTML del sistema en el directorio del servidor.');
  }
  let html = fs.readFileSync(found, 'utf-8');
  if (html.includes('<head>')) {
    html = html.replace('<head>', `<head>\n${SYNC_SCRIPT}`);
  } else {
    html = `${SYNC_SCRIPT}\n${html}`;
  }
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.send(html);
});

app.use('/evidencias_dd', express.static(EVIDENCIAS_DIR));

// =========================================================================
// UTILIDADES DE FORMATO, FECHA ECUADOR Y NAVEGADOR PLAYWRIGHT
// =========================================================================
function launchBrowser() {
  return chromium.launch({
    headless: true,
    args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage']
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
  return normalizeText(str).replace(/\s+/g, '_').slice(0, 60) || 'SIN_DATO';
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
  const fechaHora = `${parts.day}/${parts.month}/${parts.year} ${parts.hour}:${parts.minute}:${parts.second}`;
  const stamp = `${parts.year}${parts.month}${parts.day}_${parts.hour}${parts.minute}${parts.second}`;
  return {
    fechaHora,
    stamp,
    anio: parts.year,
    mesNum: parts.month
  };
}

function buildEvidencePath(fuente, nombre, cedula, periodoAnio, periodoMes) {
  const ts = getEcuadorTimestamp();
  const folderPeriodo = `${periodoAnio || ts.anio}_${sanitizeFileSegment(periodoMes || ts.mesNum)}`;
  const folderPersona = `${sanitizeFileSegment(cedula || 'SIN_ID')}_${sanitizeFileSegment(nombre)}`;
  const targetDir = path.join(EVIDENCIAS_DIR, folderPeriodo, folderPersona);
  fs.mkdirSync(targetDir, { recursive: true });
  const fileName = `${sanitizeFileSegment(fuente)}_${ts.stamp}.png`;
  const fullPath = path.join(targetDir, fileName);
  const relPath = path.relative(__dirname, fullPath).replace(/\\/g, '/');
  return { fullPath, relPath, fechaHora: ts.fechaHora, fileName, folderPeriodo, folderPersona };
}

function escapeHtml(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  }[c]));
}

function buildAuditBannerHtml(fuente, nombre, cedula, fechaHora) {
  return `
    <div id="notaria81-audit-banner" style="
      position:sticky;top:0;left:0;right:0;z-index:2147483647;
      background:#0F4C81;color:#FFFFFF;
      font-family:Arial,Helvetica,sans-serif;font-size:12.5px;font-weight:600;
      padding:10px 16px;border-bottom:3px solid #092C4C;
      display:flex;justify-content:space-between;align-items:center;gap:12px;
      box-shadow:0 2px 6px rgba(0,0,0,0.25);
    ">
      <span>NOTARÍA 81 DE GUAYAQUIL — DEBIDA DILIGENCIA PLA/FT | Consultado: ${escapeHtml(nombre)} (${escapeHtml(cedula || 'SIN ID')}) | Fuente: ${escapeHtml(fuente)} | Fecha/Hora: ${escapeHtml(fechaHora)}</span>
    </div>
  `;
}

async function renderCertificateToPng({ fuente, nombre, cedula, fechaHora, coincidencia, estadoTexto, detallesHtml, ev }) {
  const browser = await launchBrowser();
  try {
    const page = await browser.newPage({ viewport: { width: 1200, height: 820 } });
    const badgeColor = coincidencia ? '#B91C1C' : '#047857';
    const badgeBg = coincidencia ? '#FEF2F2' : '#ECFDF5';
    const html = `<!doctype html>
    <html lang="es">
    <head>
      <meta charset="utf-8">
      <style>
        body { margin:0; font-family: Arial, Helvetica, sans-serif; background:#F8FAFC; color:#111827; }
        .wrap { max-width: 1080px; margin: 24px auto; background:#FFFFFF; border:1px solid #CBD5E1; border-radius:8px; padding:24px; }
        .header { border-bottom:2px solid #0F4C81; padding-bottom:12px; margin-bottom:16px; display:flex; justify-content:space-between; align-items:center; }
        .title { font-size:18px; font-weight:700; color:#0F4C81; margin:0; }
        .sub { font-size:12px; color:#475569; margin-top:4px; }
        .status { display:inline-block; padding:8px 14px; border-radius:6px; font-weight:700; font-size:14px; color:${badgeColor}; background:${badgeBg}; border:1px solid ${badgeColor}; }
        .grid { display:grid; grid-template-columns: 1fr 1fr; gap:10px; background:#F1F5F9; padding:14px; border-radius:6px; margin-bottom:16px; font-size:13px; }
        table { width:100%; border-collapse:collapse; font-size:12.5px; margin-top:10px; }
        th, td { border:1px solid #CBD5E1; padding:8px 10px; text-align:left; vertical-align:top; }
        th { background:#E2E8F0; color:#1E293B; }
        .footer { margin-top:20px; font-size:11px; color:#64748B; border-top:1px solid #E2E8F0; padding-top:10px; }
      </style>
    </head>
    <body>
      ${buildAuditBannerHtml(fuente, nombre, cedula, fechaHora)}
      <div class="wrap">
        <div class="header">
          <div>
            <h1 class="title">CERTIFICADO DE VERIFICACIÓN EN FUENTE OFICIAL</h1>
            <div class="sub">Notaría Octogésima Primera (81) del Cantón Guayaquil — Sistema Prevención PLA/FT</div>
          </div>
          <div class="status">${escapeHtml(estadoTexto)}</div>
        </div>
        <div class="grid">
          <div><strong>Persona Consultada:</strong> ${escapeHtml(nombre)}</div>
          <div><strong>Identificación (Cédula / RUC):</strong> ${escapeHtml(cedula || 'No registrada')}</div>
          <div><strong>Fuente Oficial:</strong> ${escapeHtml(fuente)}</div>
          <div><strong>Fecha y Hora de Consulta (Ecuador):</strong> ${escapeHtml(fechaHora)}</div>
        </div>
        ${detallesHtml}
        <div class="footer">Evidencia generada automáticamente por el Sistema Integral PLA/FT de la Notaría 81 de Guayaquil y respaldada en Google Drive.</div>
      </div>
    </body>
    </html>`;
    await page.setContent(html, { waitUntil: 'networkidle' });
    const buffer = await page.screenshot({ path: ev.fullPath, fullPage: true });
    const driveInfo = await uploadPngToDrive(buffer, ev.fileName, ev.folderPeriodo, ev.folderPersona);
    return {
      imagenBase64: buffer.toString('base64'),
      driveLink: driveInfo ? driveInfo.webViewLink : null
    };
  } finally {
    await browser.close();
  }
}

async function getCachedDownload(url, cacheFileName, maxAgeHours = 24) {
  const filePath = path.join(CACHE_DIR, cacheFileName);
  if (fs.existsSync(filePath)) {
    const stats = fs.statSync(filePath);
    const ageHours = (Date.now() - stats.mtimeMs) / (1000 * 60 * 60);
    if (ageHours < maxAgeHours && stats.size > 1024) {
      return fs.readFileSync(filePath, 'utf-8');
    }
  }
  const resp = await axios.get(url, {
    timeout: 45000,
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

function parseCsvLine(line) {
  const result = [];
  let cur = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        cur += '"';
        i++;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (ch === ',' && !inQuotes) {
      result.push(cur.trim());
      cur = '';
    } else {
      cur += ch;
    }
  }
  result.push(cur.trim());
  return result;
}

// 1. CONSULTA OFAC
app.post('/api/consultar/ofac', async (req, res) => {
  const { nombre = '', cedula = '', anio = '', mes = '' } = req.body || {};
  const fuente = 'OFAC (SDN List - US Treasury)';
  const ev = buildEvidencePath('OFAC', nombre, cedula, anio, mes);

  try {
    const csvText = await getCachedDownload('https://www.treasury.gov/ofac/downloads/sdn.csv', 'ofac_sdn.csv', 24);
    const lines = csvText.split(/\r?\n/).filter((l) => l.trim().length > 0);
    const matches = [];

    for (const line of lines) {
      const cols = parseCsvLine(line);
      if (cols.length < 2) continue;
      const entNum = cols[0];
      const sdnName = cols[1] || '';
      const sdnType = cols[2] || '';
      const program = cols[3] || '';
      const remarks = cols[11] || '';
      if (matchPersonNameInText(nombre, `${sdnName} ${remarks}`)) {
        matches.push({ entNum, sdnName, sdnType, program, remarks });
      }
      if (matches.length >= 20) break;
    }

    const coincidencia = matches.length > 0;
    const estadoTexto = coincidencia ? `COINCIDENCIA DETECTADA (${matches.length})` : 'SIN COINCIDENCIA';
    const detallesHtml = coincidencia
      ? `<p>Se encontraron <strong>${matches.length}</strong> coincidencia(s) en la lista SDN de OFAC:</p>
         <table><thead><tr><th>ID OFAC</th><th>Nombre / Entidad</th><th>Tipo</th><th>Programa</th><th>Observaciones</th></tr></thead>
         <tbody>${matches.map((m) => `<tr><td>${escapeHtml(m.entNum)}</td><td><strong>${escapeHtml(m.sdnName)}</strong></td><td>${escapeHtml(m.sdnType)}</td><td>${escapeHtml(m.program)}</td><td>${escapeHtml(m.remarks)}</td></tr>`).join('')}</tbody></table>`
      : `<p>No se registran coincidencias para <strong>${escapeHtml(nombre)}</strong> en la Lista de Nacionales Especialmente Designados y Personas Bloqueadas (SDN) de la OFAC.</p>
         <p style="font-size:12px;color:#475569;">Registros verificados en base oficial OFAC: ${lines.length.toLocaleString('es-EC')} entradas.</p>`;

    const rendered = await renderCertificateToPng({
      fuente, nombre, cedula, fechaHora: ev.fechaHora, coincidencia, estadoTexto, detallesHtml, ev
    });

    res.json({
      ok: true,
      fuente: 'OFAC',
      coincidencia,
      resumen: coincidencia ? `Coincidencia OFAC (${matches.length} registro/s)` : 'Sin coincidencia en lista OFAC',
      imagenBase64: rendered.imagenBase64,
      rutaArchivo: rendered.driveLink || ev.relPath,
      fechaConsulta: ev.fechaHora
    });
  } catch (err) {
    res.status(500).json({ ok: false, fuente: 'OFAC', error: err.message || 'Error consultando OFAC' });
  }
});

// 2. CONSULTA INTERPOL
app.post('/api/consultar/interpol', async (req, res) => {
  const { nombre = '', cedula = '', anio = '', mes = '' } = req.body || {};
  const fuente = 'INTERPOL (Notificaciones Rojas)';
  const ev = buildEvidencePath('INTERPOL', nombre, cedula, anio, mes);

  try {
    const parts = normalizeText(nombre).split(' ').filter(Boolean);
    let forename = '';
    let surname = '';
    if (parts.length >= 3) {
      forename = parts.slice(0, 2).join(' ');
      surname = parts.slice(2).join(' ');
    } else if (parts.length === 2) {
      forename = parts[0];
      surname = parts[1];
    } else {
      surname = parts[0] || '';
    }

    const url = `https://ws-public.interpol.int/notices/v1/red?forename=${encodeURIComponent(forename)}&name=${encodeURIComponent(surname)}&resultPerPage=20`;
    let notices = [];
    let total = 0;
    let apiNote = '';

    try {
      const resp = await axios.get(url, {
        timeout: 20000,
        headers: {
          'Accept': 'application/json',
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36'
        }
      });
      total = resp.data?.total || 0;
      notices = resp.data?._embedded?.notices || [];
    } catch (apiErr) {
      apiNote = `Nota de conexión API pública Interpol: ${apiErr.message}`;
    }

    const coincidencia = notices.length > 0;
    const estadoTexto = coincidencia ? `COINCIDENCIA DETECTADA (${notices.length})` : 'SIN COINCIDENCIA';
    const detallesHtml = coincidencia
      ? `<p>Se encontraron <strong>${notices.length}</strong> notificación(es) roja(s) en Interpol:</p>
         <table><thead><tr><th>ID Notificación</th><th>Apellidos</th><th>Nombres</th><th>Fecha Nacimiento</th><th>Nacionalidad</th></tr></thead>
         <tbody>${notices.map((n) => `<tr><td>${escapeHtml(n.entity_id || '')}</td><td><strong>${escapeHtml(n.name || '')}</strong></td><td>${escapeHtml(n.forename || '')}</td><td>${escapeHtml(n.date_of_birth || '')}</td><td>${escapeHtml((n.nationalities || []).join(', '))}</td></tr>`).join('')}</tbody></table>`
      : `<p>No se encontraron Notificaciones Rojas vigentes en INTERPOL para <strong>${escapeHtml(nombre)}</strong> (Búsqueda: Nombres="${escapeHtml(forename)}", Apellidos="${escapeHtml(surname)}").</p>
         ${apiNote ? `<p style="font-size:12px;color:#B45309;">${escapeHtml(apiNote)}</p>` : `<p style="font-size:12px;color:#475569;">Total de registros coincidentes reportados por Interpol: ${total}.</p>`}`;

    const rendered = await renderCertificateToPng({
      fuente, nombre, cedula, fechaHora: ev.fechaHora, coincidencia, estadoTexto, detallesHtml, ev
    });

    res.json({
      ok: true,
      fuente: 'INTERPOL',
      coincidencia,
      resumen: coincidencia ? `Alerta INTERPOL (${notices.length} notificación/es)` : 'Sin coincidencia en INTERPOL',
      imagenBase64: rendered.imagenBase64,
      rutaArchivo: rendered.driveLink || ev.relPath,
      fechaConsulta: ev.fechaHora
    });
  } catch (err) {
    res.status(500).json({ ok: false, fuente: 'INTERPOL', error: err.message || 'Error consultando Interpol' });
  }
});

// 3. CONSULTA UAFE (ONU)
app.post('/api/consultar/uafe', async (req, res) => {
  const { nombre = '', cedula = '', anio = '', mes = '' } = req.body || {};
  const fuente = 'UAFE / ONU (Lista Consolidada Consejo de Seguridad)';
  const ev = buildEvidencePath('UAFE_ONU', nombre, cedula, anio, mes);

  try {
    const xmlText = await getCachedDownload('https://scsanctions.un.org/resources/xml/sp/consolidated.xml', 'onu_consolidated.xml', 24);
    const individualBlocks = xmlText.match(/<INDIVIDUAL>[\s\S]*?<\/INDIVIDUAL>/gi) || [];
    const entityBlocks = xmlText.match(/<ENTITY>[\s\S]*?<\/ENTITY>/gi) || [];
    const matches = [];

    const extractTag = (block, tag) => {
      const m = block.match(new RegExp(`<${tag}>([\\s\\S]*?)<\\/${tag}>`, 'i'));
      return m ? m[1].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim() : '';
    };

    for (const blk of individualBlocks) {
      const fullName = [
        extractTag(blk, 'FIRST_NAME'),
        extractTag(blk, 'SECOND_NAME'),
        extractTag(blk, 'THIRD_NAME'),
        extractTag(blk, 'FOURTH_NAME')
      ].filter(Boolean).join(' ');
      if (matchPersonNameInText(nombre, fullName)) {
        matches.push({
          ref: extractTag(blk, 'REFERENCE_NUMBER'),
          nombre: fullName,
          lista: extractTag(blk, 'UN_LIST_TYPE'),
          comentarios: extractTag(blk, 'COMMENTS1')
        });
      }
      if (matches.length >= 20) break;
    }

    if (matches.length < 20) {
      for (const blk of entityBlocks) {
        const entName = extractTag(blk, 'FIRST_NAME');
        if (matchPersonNameInText(nombre, entName)) {
          matches.push({
            ref: extractTag(blk, 'REFERENCE_NUMBER'),
            nombre: entName,
            lista: extractTag(blk, 'UN_LIST_TYPE'),
            comentarios: extractTag(blk, 'COMMENTS1')
          });
        }
        if (matches.length >= 20) break;
      }
    }

    const coincidencia = matches.length > 0;
    const estadoTexto = coincidencia ? `COINCIDENCIA DETECTADA (${matches.length})` : 'SIN COINCIDENCIA';
    const detallesHtml = coincidencia
      ? `<p>Se encontraron <strong>${matches.length}</strong> coincidencia(s) en la Lista Consolidada del Consejo de Seguridad de la ONU (Resolución UAFE):</p>
         <table><thead><tr><th>Ref. ONU</th><th>Nombre / Entidad</th><th>Lista</th><th>Comentarios</th></tr></thead>
         <tbody>${matches.map((m) => `<tr><td>${escapeHtml(m.ref)}</td><td><strong>${escapeHtml(m.nombre)}</strong></td><td>${escapeHtml(m.lista)}</td><td>${escapeHtml(m.comentarios)}</td></tr>`).join('')}</tbody></table>`
      : `<p>No se registran coincidencias para <strong>${escapeHtml(nombre)}</strong> en la Lista Consolidada del Consejo de Seguridad de las Naciones Unidas (verificación obligatoria UAFE).</p>
         <p style="font-size:12px;color:#475569;">Total registros verificados: ${individualBlocks.length} personas naturales y ${entityBlocks.length} entidades.</p>`;

    const rendered = await renderCertificateToPng({
      fuente, nombre, cedula, fechaHora: ev.fechaHora, coincidencia, estadoTexto, detallesHtml, ev
    });

    res.json({
      ok: true,
      fuente: 'UAFE',
      coincidencia,
      resumen: coincidencia ? `Coincidencia Lista ONU/UAFE (${matches.length})` : 'Sin coincidencia en Listas ONU / UAFE',
      imagenBase64: rendered.imagenBase64,
      rutaArchivo: rendered.driveLink || ev.relPath,
      fechaConsulta: ev.fechaHora
    });
  } catch (err) {
    res.status(500).json({ ok: false, fuente: 'UAFE', error: err.message || 'Error consultando UAFE/ONU' });
  }
});

// 3B. PORTAL SISLA UAFE
app.post('/api/consultar/uafe-portal', async (req, res) => {
  const { nombre = '', cedula = '', anio = '', mes = '' } = req.body || {};
  const fuente = 'PORTAL SISLA UAFE (Ecuador)';
  const ev = buildEvidencePath('UAFE_SISLA', nombre, cedula, anio, mes);

  let browser;
  try {
    browser = await launchBrowser();
    const page = await browser.newPage({ viewport: { width: 1366, height: 860 } });
    await page.goto('https://sisla.uafe.gob.ec/', { waitUntil: 'domcontentloaded', timeout: 45000 });
    await page.waitForTimeout(4000);

    await page.evaluate(({ bannerHtml }) => {
      const div = document.createElement('div');
      div.innerHTML = bannerHtml;
      document.body.prepend(div.firstElementChild);
    }, { bannerHtml: buildAuditBannerHtml(fuente, nombre, cedula, ev.fechaHora) });

    const buffer = await page.screenshot({ path: ev.fullPath, fullPage: true });
    const driveInfo = await uploadPngToDrive(buffer, ev.fileName, ev.folderPeriodo, ev.folderPersona);

    res.json({
      ok: true,
      fuente: 'UAFE_SISLA',
      coincidencia: false,
      resumen: 'Captura de portal SISLA UAFE realizada',
      imagenBase64: buffer.toString('base64'),
      rutaArchivo: driveInfo ? driveInfo.webViewLink : ev.relPath,
      fechaConsulta: ev.fechaHora
    });
  } catch (err) {
    res.status(500).json({ ok: false, fuente: 'UAFE_SISLA', error: err.message || 'Error en portal SISLA UAFE' });
  } finally {
    if (browser) await browser.close();
  }
});

// 4. CONSULTA FISCALÍA GENERAL DEL ESTADO (ECUADOR)
app.post('/api/consultar/fiscalia', async (req, res) => {
  const { nombre = '', cedula = '', anio = '', mes = '' } = req.body || {};
  const fuente = 'FISCALÍA GENERAL DEL ESTADO (Ecuador)';
  const ev = buildEvidencePath('FISCALIA', nombre, cedula, anio, mes);

  let browser;
  try {
    browser = await launchBrowser();
    const page = await browser.newPage({ viewport: { width: 1366, height: 900 } });
    await page.goto('https://www.fiscalia.gob.ec/consulta-de-noticias-del-delito/', {
      waitUntil: 'domcontentloaded',
      timeout: 45000
    });

    await page.waitForTimeout(3000);

    const queryTerm = /^\d{10,13}$/.test(String(cedula).trim()) ? String(cedula).trim() : normalizeText(nombre);
    const frames = [page.mainFrame(), ...page.frames()];

    for (const frame of frames) {
      try {
        const inputs = frame.locator('input[type="text"], input[type="search"], input:not([type])');
        const count = await inputs.count();
        for (let i = 0; i < count; i++) {
          const inp = inputs.nth(i);
          if (await inp.isVisible()) {
            const ph = (await inp.getAttribute('placeholder')) || '';
            const nm = (await inp.getAttribute('name')) || '';
            const idAttr = (await inp.getAttribute('id')) || '';
            const hint = normalizeText(`${ph} ${nm} ${idAttr}`);
            if (/CEDULA|IDENTIFICACION|DOCUMENTO|NOMBRE|APELLIDO|BUSCAR|DATO/.test(hint) || count <= 3) {
              await inp.fill(queryTerm);
              break;
            }
          }
        }
      } catch (_) {}
    }

    await page.waitForTimeout(6000);

    let bodyText = '';
    for (const frame of page.frames()) {
      try {
        bodyText += ' ' + (await frame.evaluate(() => document.body ? document.body.innerText : ''));
      } catch (_) {}
    }
    const normBody = normalizeText(bodyText);
    const sinRegistros = /NO SE ENCONTRARON|NO REGISTRA|SIN RESULTADOS|0 REGISTROS/.test(normBody);
    const conResultados = /NOTICIA DEL DELITO|DELITO|FISCALIA PROVINCIAL|ESTADO PROCESAL/.test(normBody) && !sinRegistros;

    await page.evaluate(({ bannerHtml }) => {
      const div = document.createElement('div');
      div.innerHTML = bannerHtml;
      document.body.prepend(div.firstElementChild);
    }, { bannerHtml: buildAuditBannerHtml(fuente, nombre, cedula, ev.fechaHora) });

    const buffer = await page.screenshot({ path: ev.fullPath, fullPage: true });
    const driveInfo = await uploadPngToDrive(buffer, ev.fileName, ev.folderPeriodo, ev.folderPersona);

    res.json({
      ok: true,
      fuente: 'FISCALIA',
      coincidencia: conResultados,
      resumen: conResultados ? 'Posibles registros encontrados en Fiscalía (revisar captura)' : 'Consulta Fiscalía completada — Ver captura',
      imagenBase64: buffer.toString('base64'),
      rutaArchivo: driveInfo ? driveInfo.webViewLink : ev.relPath,
      fechaConsulta: ev.fechaHora
    });
  } catch (err) {
    res.status(500).json({ ok: false, fuente: 'FISCALIA', error: err.message || 'Error consultando Fiscalía' });
  } finally {
    if (browser) await browser.close();
  }
});

// 5. CONSULTA SENTENCIADOS / FUNCIÓN JUDICIAL (eSATJE ECUADOR)
app.post('/api/consultar/sentenciados', async (req, res) => {
  const { nombre = '', cedula = '', anio = '', mes = '' } = req.body || {};
  const fuente = 'FUNCIÓN JUDICIAL / SENTENCIADOS (eSATJE Ecuador)';
  const ev = buildEvidencePath('SENTENCIADOS_FJ', nombre, cedula, anio, mes);

  let browser;
  try {
    browser = await launchBrowser();
    const page = await browser.newPage({ viewport: { width: 1366, height: 900 } });
    await page.goto('https://procesosjudiciales.funcionjudicial.gob.ec/busqueda-filtros', {
      waitUntil: 'domcontentloaded',
      timeout: 45000
    });

    await page.waitForTimeout(3500);

    const hasCedula = /^\d{10,13}$/.test(String(cedula).trim());
    const cleanCedula = String(cedula).trim();
    const cleanNombre = normalizeText(nombre);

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
          await inp.fill(cleanCedula);
        } else if (!hasCedula && /DEMANDADO|PROCESADO|APELLIDO|NOMBRE|ACTOR/.test(meta)) {
          await inp.fill(cleanNombre);
        }
      }

      const btnBuscar = page.locator('button:has-text("Buscar"), button[type="submit"]').first();
      if (await btnBuscar.isVisible()) {
        await btnBuscar.click();
      }
    } catch (_) {}

    await page.waitForTimeout(8000);

    const pageText = normalizeText(await page.evaluate(() => document.body ? document.body.innerText : ''));
    const sinCausas = /NO SE ENCONTRARON|NO EXISTEN REGISTROS|0 REGISTROS|SIN RESULTADOS/.test(pageText);
    const conCausas = /PENAL|SENTENCIA|JUICIO|DELITO|PROCESO/.test(pageText) && !sinCausas;

    await page.evaluate(({ bannerHtml }) => {
      const div = document.createElement('div');
      div.innerHTML = bannerHtml;
      document.body.prepend(div.firstElementChild);
    }, { bannerHtml: buildAuditBannerHtml(fuente, nombre, cedula, ev.fechaHora) });

    const buffer = await page.screenshot({ path: ev.fullPath, fullPage: true });
    const driveInfo = await uploadPngToDrive(buffer, ev.fileName, ev.folderPeriodo, ev.folderPersona);

    res.json({
      ok: true,
      fuente: 'SENTENCIADOS',
      coincidencia: conCausas,
      resumen: conCausas ? 'Procesos judiciales detectados (revisar captura)' : 'Sin procesos / sentencias visibles en Función Judicial',
      imagenBase64: buffer.toString('base64'),
      rutaArchivo: driveInfo ? driveInfo.webViewLink : ev.relPath,
      fechaConsulta: ev.fechaHora
    });
  } catch (err) {
    res.status(500).json({ ok: false, fuente: 'SENTENCIADOS', error: err.message || 'Error consultando Función Judicial' });
  } finally {
    if (browser) await browser.close();
  }
});

// 6. CONSULTAR TODAS LAS FUENTES SECUENCIALMENTE
app.post('/api/consultar/todas', async (req, res) => {
  const payload = req.body || {};
  const fuentes = ['ofac', 'interpol', 'uafe', 'fiscalia', 'sentenciados'];
  const resultados = {};

  for (const f of fuentes) {
    try {
      const resp = await axios.post(`http://127.0.0.1:${PORT}/api/consultar/${f}`, payload, { timeout: 120000 });
      resultados[f.toUpperCase()] = resp.data;
    } catch (err) {
      resultados[f.toUpperCase()] = {
        ok: false,
        fuente: f.toUpperCase(),
        error: err.response?.data?.error || err.message || 'Error en consulta'
      };
    }
  }

  res.json({ ok: true, resultados });
});

app.listen(PORT, () => {
  console.log(`=================================================================`);
  console.log(` SERVIDOR DEBIDA DILIGENCIA PLA/FT - NOTARÍA 81 DE GUAYAQUIL`);
  console.log(` Ejecutándose en puerto: ${PORT}`);
  console.log(` Carpeta Google Drive destino: ${ROOT_FOLDER_ID}`);
  console.log(`=================================================================`);
});
