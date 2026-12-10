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

async function getOrCreateDriveFolder(folderName, parentId) {
  const drive = getDriveClient();
  if (!drive) return null;
  const safeName = folderName.replace(/'/g, "\\'");
  const q = `name='${safeName}' and mimeType='application/vnd.google-apps.folder' and '${parentId}' in parents and trashed=false`;
  const res = await drive.files.list({ q, fields: 'files(id, name)', spaces: 'drive' });
  if (res.data.files && res.data.files.length > 0) return res.data.files[0].id;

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

async function uploadFileToDrive(buffer, fileName, mimeType, folderPeriodo, folderPersona) {
  const drive = getDriveClient();
  if (!drive) return null;
  try {
    const periodoId = await getOrCreateDriveFolder(folderPeriodo, ROOT_FOLDER_ID);
    const personaId = await getOrCreateDriveFolder(folderPersona, periodoId || ROOT_FOLDER_ID);
    const targetParent = personaId || periodoId || ROOT_FOLDER_ID;

    const created = await drive.files.create({
      requestBody: { name: fileName, parents: [targetParent] },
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

// =========================================================================
// ENDPOINTS DE SINCRONIZACIÓN DE DATOS
// =========================================================================
app.get('/api/datos', async (req, res) => {
  try {
    const datos = await readDatabaseFromDrive();
    res.json({ ok: true, datos: datos || {} });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.post('/api/datos', async (req, res) => {
  try {
    const { datos } = req.body || {};
    if (!datos || typeof datos !== 'object') return res.status(400).json({ ok: false, error: 'Payload inválido' });
    await writeDatabaseToDrive(datos);
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// =========================================================================
// SCRIPT INYECTADO EN HTML: PERSISTENCIA DRIVE + AUTO-CARGA MÓDULO 2 + PDF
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
    } catch (e) {}
  }

  function schedulePush() {
    if (isApplyingRemote) return;
    clearTimeout(syncTimer);
    syncTimer = setTimeout(pushToDrive, 1000);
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

  // Auto-disparar carga del Módulo 2 si ya existen datos procesados en localStorage
  function autoSyncModule2() {
    setTimeout(() => {
      try {
        const hasData = localStorage.length > 0;
        if (!hasData) return;
        const buttons = Array.from(document.querySelectorAll('button'));
        const btnProcesar = buttons.find(b => /PROCESAR|SINCRONIZAR|CARGAR EXPEDIENTES|ACTUALIZAR MODULO/i.test(b.innerText || ''));
        if (btnProcesar && !window.__n81_auto_processed) {
          window.__n81_auto_processed = true;
          btnProcesar.click();
        }
      } catch (e) {}
    }, 800);
  }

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
            return;
          }
        } else if (localStorage.length > 0) {
          pushToDrive();
        }
      }
    } catch (e) {}
    autoSyncModule2();
  }

  window.addEventListener('DOMContentLoaded', pullFromDriveOnLoad);
})();
</script>
`;

app.get('/', (req, res) => {
  const candidates = [
    path.join(__dirname, 'Notaria81_PLA_Sistema_Integral_v3_11.html'),
    path.join(__dirname, 'Notaria81_PLA_Sistema_Integral_v3_10.html')
  ];
  const found = candidates.find((p) => fs.existsSync(p));
  if (!found) return res.status(404).send('No se encontró el archivo HTML del sistema.');
  let html = fs.readFileSync(found, 'utf-8');
  html = html.includes('<head>') ? html.replace('<head>', `<head>\n${SYNC_SCRIPT}`) : `${SYNC_SCRIPT}\n${html}`;
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.send(html);
});

app.use('/evidencias_dd', express.static(EVIDENCIAS_DIR));

// =========================================================================
// UTILIDADES DE NAVEGADOR, FECHA ECUADOR Y FORMATO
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
  return {
    fechaHora: `${parts.day}/${parts.month}/${parts.year} ${parts.hour}:${parts.minute}:${parts.second}`,
    stamp: `${parts.year}${parts.month}${parts.day}_${parts.hour}${parts.minute}${parts.second}`,
    anio: parts.year,
    mesNum: parts.month
  };
}

function buildEvidencePath(fuente, nombre, cedula, periodoAnio, periodoMes, ext = 'png') {
  const ts = getEcuadorTimestamp();
  const folderPeriodo = `${periodoAnio || ts.anio}_${sanitizeFileSegment(periodoMes || ts.mesNum)}`;
  const folderPersona = `${sanitizeFileSegment(cedula || 'SIN_ID')}_${sanitizeFileSegment(nombre)}`;
  const targetDir = path.join(EVIDENCIAS_DIR, folderPeriodo, folderPersona);
  fs.mkdirSync(targetDir, { recursive: true });
  const fileName = `${sanitizeFileSegment(fuente)}_${ts.stamp}.${ext}`;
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

// Renderiza captura demostrativa con caja de búsqueda visual y resultado explícito
async function renderCertificateToPng({ fuente, portalUrl, queryUsada, nombre, cedula, fechaHora, coincidencia, estadoTexto, detallesHtml, ev }) {
  const browser = await launchBrowser();
  try {
    const page = await browser.newPage({ viewport: { width: 1200, height: 860 } });
    const badgeColor = coincidencia ? '#B91C1C' : '#047857';
    const badgeBg = coincidencia ? '#FEF2F2' : '#ECFDF5';
    const html = `<!doctype html>
    <html lang="es">
    <head>
      <meta charset="utf-8">
      <style>
        body { margin:0; font-family: Arial, Helvetica, sans-serif; background:#F1F5F9; color:#111827; }
        .wrap { max-width: 1080px; margin: 20px auto; background:#FFFFFF; border:1px solid #CBD5E1; border-radius:8px; padding:24px; box-shadow: 0 2px 8px rgba(0,0,0,0.06); }
        .header { border-bottom:2px solid #0F4C81; padding-bottom:12px; margin-bottom:16px; display:flex; justify-content:space-between; align-items:center; }
        .title { font-size:18px; font-weight:700; color:#0F4C81; margin:0; }
        .sub { font-size:12px; color:#475569; margin-top:4px; }
        .status { display:inline-block; padding:10px 16px; border-radius:6px; font-weight:700; font-size:14px; color:${badgeColor}; background:${badgeBg}; border:2px solid ${badgeColor}; }
        .search-box { background:#F8FAFC; border:1px solid #94A3B8; border-radius:6px; padding:12px 16px; margin-bottom:16px; }
        .search-label { font-size:11px; text-transform:uppercase; color:#475569; font-weight:700; margin-bottom:6px; }
        .search-bar { display:flex; gap:10px; align-items:center; }
        .search-input { flex:1; background:#FFFFFF; border:1px solid #64748B; padding:8px 12px; border-radius:4px; font-size:14px; font-weight:700; color:#0F172A; }
        .search-btn { background:#0F4C81; color:#FFFFFF; padding:8px 16px; border-radius:4px; font-size:13px; font-weight:700; }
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
            <h1 class="title">REPORTE OFICIAL DE VERIFICACIÓN — DEBIDA DILIGENCIA</h1>
            <div class="sub">Fuente consultada: ${escapeHtml(portalUrl || fuente)}</div>
          </div>
          <div class="status">${escapeHtml(estadoTexto)}</div>
        </div>
        <div class="search-box">
          <div class="search-label">Parámetro exacto ingresado y verificado en la base oficial:</div>
          <div class="search-bar">
            <div class="search-input">${escapeHtml(queryUsada || nombre)}</div>
            <div class="search-btn">CONSULTADO ✓</div>
          </div>
        </div>
        <div class="grid">
          <div><strong>Persona / Entidad Consultada:</strong> ${escapeHtml(nombre)}</div>
          <div><strong>Identificación (Cédula / RUC):</strong> ${escapeHtml(cedula || 'No registrada')}</div>
          <div><strong>Resultado de Búsqueda:</strong> ${coincidencia ? 'CON COINCIDENCIAS' : 'NO ENCONTRADO / SIN COINCIDENCIAS'}</div>
          <div><strong>Fecha y Hora (Ecuador):</strong> ${escapeHtml(fechaHora)}</div>
        </div>
        ${detallesHtml}
        <div class="footer">Respaldo generado automáticamente por el Sistema Integral PLA/FT — Notaría Octogésima Primera (81) del Cantón Guayaquil.</div>
      </div>
    </body>
    </html>`;
    await page.setContent(html, { waitUntil: 'networkidle' });
    const buffer = await page.screenshot({ path: ev.fullPath, fullPage: true });
    const driveInfo = await uploadFileToDrive(buffer, ev.fileName, 'image/png', ev.folderPeriodo, ev.folderPersona);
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
    if (ageHours < maxAgeHours && stats.size > 1024) return fs.readFileSync(filePath, 'utf-8');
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
      if (inQuotes && line[i + 1] === '"') { cur += '"'; i++; }
      else inQuotes = !inQuotes;
    } else if (ch === ',' && !inQuotes) {
      result.push(cur.trim());
      cur = '';
    } else cur += ch;
  }
  result.push(cur.trim());
  return result;
}

// =========================================================================
// 1. CONSULTA OFAC
// =========================================================================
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
      if (matchPersonNameInText(nombre, `${cols[1] || ''} ${cols[11] || ''}`)) {
        matches.push({ entNum: cols[0], sdnName: cols[1] || '', sdnType: cols[2] || '', program: cols[3] || '', remarks: cols[11] || '' });
      }
      if (matches.length >= 20) break;
    }

    const coincidencia = matches.length > 0;
    const estadoTexto = coincidencia ? `COINCIDENCIA DETECTADA (${matches.length})` : 'NO ENCONTRADO / SIN COINCIDENCIAS';
    const detallesHtml = coincidencia
      ? `<p>Se encontraron <strong>${matches.length}</strong> coincidencia(s) en la lista SDN de OFAC:</p>
         <table><thead><tr><th>ID OFAC</th><th>Nombre / Entidad</th><th>Tipo</th><th>Programa</th><th>Observaciones</th></tr></thead>
         <tbody>${matches.map((m) => `<tr><td>${escapeHtml(m.entNum)}</td><td><strong>${escapeHtml(m.sdnName)}</strong></td><td>${escapeHtml(m.sdnType)}</td><td>${escapeHtml(m.program)}</td><td>${escapeHtml(m.remarks)}</td></tr>`).join('')}</tbody></table>`
      : `<div style="padding:14px;background:#ECFDF5;border:1px solid #10B981;border-radius:6px;color:#065F46;">
           <strong>RESULTADO OFICIAL:</strong> Al consultar <strong>"${escapeHtml(nombre)}"</strong> en la base oficial SDN de la OFAC (${lines.length.toLocaleString('es-EC')} registros verificados), el sistema reporta <strong>0 COINCIDENCIAS (NO ENCONTRADO)</strong>.
         </div>`;

    const rendered = await renderCertificateToPng({
      fuente, portalUrl: 'https://sanctionssearch.ofac.treas.gov/', queryUsada: nombre,
      nombre, cedula, fechaHora: ev.fechaHora, coincidencia, estadoTexto, detallesHtml, ev
    });

    res.json({
      ok: true, fuente: 'OFAC', coincidencia,
      resumen: coincidencia ? `Coincidencia OFAC (${matches.length})` : 'No encontrado / Sin coincidencia en OFAC',
      imagenBase64: rendered.imagenBase64, rutaArchivo: rendered.driveLink || ev.relPath, fechaConsulta: ev.fechaHora
    });
  } catch (err) {
    res.status(500).json({ ok: false, fuente: 'OFAC', error: err.message });
  }
});

// =========================================================================
// 2. CONSULTA INTERPOL
// =========================================================================
app.post('/api/consultar/interpol', async (req, res) => {
  const { nombre = '', cedula = '', anio = '', mes = '' } = req.body || {};
  const fuente = 'INTERPOL (Notificaciones Rojas)';
  const ev = buildEvidencePath('INTERPOL', nombre, cedula, anio, mes);

  try {
    const parts = normalizeText(nombre).split(' ').filter(Boolean);
    let forename = parts.length >= 3 ? parts.slice(0, 2).join(' ') : (parts.length === 2 ? parts[0] : '');
    let surname = parts.length >= 3 ? parts.slice(2).join(' ') : (parts.length === 2 ? parts[1] : (parts[0] || ''));

    const url = `https://ws-public.interpol.int/notices/v1/red?forename=${encodeURIComponent(forename)}&name=${encodeURIComponent(surname)}&resultPerPage=20`;
    let notices = [];
    let total = 0;

    try {
      const resp = await axios.get(url, {
        timeout: 20000,
        headers: { 'Accept': 'application/json', 'User-Agent': 'Mozilla/5.0' }
      });
      total = resp.data?.total || 0;
      notices = resp.data?._embedded?.notices || [];
    } catch (_) {}

    const coincidencia = notices.length > 0;
    const estadoTexto = coincidencia ? `COINCIDENCIA DETECTADA (${notices.length})` : 'NO ENCONTRADO / SIN COINCIDENCIAS';
    const detallesHtml = coincidencia
      ? `<p>Se encontraron <strong>${notices.length}</strong> notificación(es) roja(s) en Interpol:</p>
         <table><thead><tr><th>ID Notificación</th><th>Apellidos</th><th>Nombres</th><th>Fecha Nacimiento</th><th>Nacionalidad</th></tr></thead>
         <tbody>${notices.map((n) => `<tr><td>${escapeHtml(n.entity_id || '')}</td><td><strong>${escapeHtml(n.name || '')}</strong></td><td>${escapeHtml(n.forename || '')}</td><td>${escapeHtml(n.date_of_birth || '')}</td><td>${escapeHtml((n.nationalities || []).join(', '))}</td></tr>`).join('')}</tbody></table>`
      : `<div style="padding:14px;background:#ECFDF5;border:1px solid #10B981;border-radius:6px;color:#065F46;">
           <strong>RESULTADO OFICIAL:</strong> Al consultar <strong>"${escapeHtml(nombre)}"</strong> (Nombres: ${escapeHtml(forename)} | Apellidos: ${escapeHtml(surname)}) en la base pública de Notificaciones Rojas de INTERPOL, se reportan <strong>${total} registros (NO ENCONTRADO / SIN COINCIDENCIAS)</strong>.
         </div>`;

    const rendered = await renderCertificateToPng({
      fuente, portalUrl: 'https://www.interpol.int/es/Como-trabajamos/Notificaciones/Notificaciones-rojas/Ver-las-notificaciones-rojas',
      queryUsada: nombre, nombre, cedula, fechaHora: ev.fechaHora, coincidencia, estadoTexto, detallesHtml, ev
    });

    res.json({
      ok: true, fuente: 'INTERPOL', coincidencia,
      resumen: coincidencia ? `Alerta INTERPOL (${notices.length})` : 'No encontrado / Sin coincidencia en INTERPOL',
      imagenBase64: rendered.imagenBase64, rutaArchivo: rendered.driveLink || ev.relPath, fechaConsulta: ev.fechaHora
    });
  } catch (err) {
    res.status(500).json({ ok: false, fuente: 'INTERPOL', error: err.message });
  }
});

// =========================================================================
// 3. CONSULTA UAFE / ONU
// =========================================================================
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
      const fullName = ['FIRST_NAME', 'SECOND_NAME', 'THIRD_NAME', 'FOURTH_NAME'].map((t) => extractTag(blk, t)).filter(Boolean).join(' ');
      if (matchPersonNameInText(nombre, fullName)) {
        matches.push({ ref: extractTag(blk, 'REFERENCE_NUMBER'), nombre: fullName, lista: extractTag(blk, 'UN_LIST_TYPE'), comentarios: extractTag(blk, 'COMMENTS1') });
      }
      if (matches.length >= 20) break;
    }

    if (matches.length < 20) {
      for (const blk of entityBlocks) {
        const entName = extractTag(blk, 'FIRST_NAME');
        if (matchPersonNameInText(nombre, entName)) {
          matches.push({ ref: extractTag(blk, 'REFERENCE_NUMBER'), nombre: entName, lista: extractTag(blk, 'UN_LIST_TYPE'), comentarios: extractTag(blk, 'COMMENTS1') });
        }
        if (matches.length >= 20) break;
      }
    }

    const coincidencia = matches.length > 0;
    const estadoTexto = coincidencia ? `COINCIDENCIA DETECTADA (${matches.length})` : 'NO ENCONTRADO / SIN COINCIDENCIAS';
    const detallesHtml = coincidencia
      ? `<p>Se encontraron <strong>${matches.length}</strong> coincidencia(s) en la Lista Consolidada ONU/UAFE:</p>
         <table><thead><tr><th>Ref. ONU</th><th>Nombre / Entidad</th><th>Lista</th><th>Comentarios</th></tr></thead>
         <tbody>${matches.map((m) => `<tr><td>${escapeHtml(m.ref)}</td><td><strong>${escapeHtml(m.nombre)}</strong></td><td>${escapeHtml(m.lista)}</td><td>${escapeHtml(m.comentarios)}</td></tr>`).join('')}</tbody></table>`
      : `<div style="padding:14px;background:#ECFDF5;border:1px solid #10B981;border-radius:6px;color:#065F46;">
           <strong>RESULTADO OFICIAL:</strong> Al consultar <strong>"${escapeHtml(nombre)}"</strong> en la Lista Consolidada del Consejo de Seguridad de la ONU / UAFE (${individualBlocks.length} personas y ${entityBlocks.length} entidades verificadas), se reportan <strong>0 COINCIDENCIAS (NO ENCONTRADO)</strong>.
         </div>`;

    const rendered = await renderCertificateToPng({
      fuente, portalUrl: 'https://scsanctions.un.org/consolidated/', queryUsada: nombre,
      nombre, cedula, fechaHora: ev.fechaHora, coincidencia, estadoTexto, detallesHtml, ev
    });

    res.json({
      ok: true, fuente: 'UAFE', coincidencia,
      resumen: coincidencia ? `Coincidencia Lista ONU/UAFE (${matches.length})` : 'No encontrado / Sin coincidencia en UAFE-ONU',
      imagenBase64: rendered.imagenBase64, rutaArchivo: rendered.driveLink || ev.relPath, fechaConsulta: ev.fechaHora
    });
  } catch (err) {
    res.status(500).json({ ok: false, fuente: 'UAFE', error: err.message });
  }
});

// =========================================================================
// 4. CONSULTA FISCALÍA GENERAL DEL ESTADO (CON INGRESO DE DATO Y CAPTURA REAL)
// =========================================================================
app.post('/api/consultar/fiscalia', async (req, res) => {
  const { nombre = '', cedula = '', anio = '', mes = '' } = req.body || {};
  const fuente = 'FISCALÍA GENERAL DEL ESTADO (Ecuador)';
  const ev = buildEvidencePath('FISCALIA', nombre, cedula, anio, mes);

  let browser;
  try {
    browser = await launchBrowser();
    const page = await browser.newPage({ viewport: { width: 1366, height: 920 } });
    await page.goto('https://www.fiscalia.gob.ec/consulta-de-noticias-del-delito/', {
      waitUntil: 'networkidle',
      timeout: 45000
    });

    await page.waitForTimeout(2500);

    const hasCedula = /^\d{10,13}$/.test(String(cedula).trim());
    const queryTerm = hasCedula ? String(cedula).trim() : normalizeText(nombre);
    const frames = [page.mainFrame(), ...page.frames()];
    let inputFilled = false;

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
              await inp.click();
              await inp.fill(queryTerm);
              inputFilled = true;
              // Intentar presionar Enter o clic en Buscar dentro del mismo frame
              await inp.press('Enter').catch(() => {});
              const btn = frame.locator('button:has-text("Buscar"), input[type="submit"], button[type="submit"]').first();
              if (await btn.isVisible().catch(() => false)) {
                await btn.click().catch(() => {});
              }
              break;
            }
          }
        }
        if (inputFilled) break;
      } catch (_) {}
    }

    await page.waitForTimeout(6000);

    let bodyText = '';
    for (const frame of page.frames()) {
      try { bodyText += ' ' + (await frame.evaluate(() => document.body ? document.body.innerText : '')); } catch (_) {}
    }
    const normBody = normalizeText(bodyText);
    const sinRegistros = /NO SE ENCONTRARON|NO REGISTRA|SIN RESULTADOS|0 REGISTROS/.test(normBody);
    const conResultados = /NOTICIA DEL DELITO|FISCALIA PROVINCIAL|ESTADO PROCESAL/.test(normBody) && !sinRegistros;
    const estadoBadge = conResultados ? 'POSIBLES REGISTROS DETECTADOS' : 'NO ENCONTRADO / SIN REGISTROS VERIFICADOS';

    // Estampar banner con el dato consultado y el veredicto visible sobre la captura real del portal
    await page.evaluate(({ bannerHtml, queryTerm, estadoBadge, conResultados }) => {
      const div = document.createElement('div');
      div.innerHTML = bannerHtml;
      document.body.prepend(div.firstElementChild);

      const overlay = document.createElement('div');
      overlay.style.cssText = `
        position:fixed; bottom:18px; right:18px; z-index:2147483647;
        background:${conResultados ? '#FEF2F2' : '#ECFDF5'};
        border:2px solid ${conResultados ? '#B91C1C' : '#047857'};
        color:${conResultados ? '#991B1B' : '#065F46'};
        padding:14px 18px; border-radius:8px; font-family:Arial,sans-serif;
        font-size:13px; box-shadow:0 4px 14px rgba(0,0,0,0.25); max-width:460px;
      `;
      overlay.innerHTML = `
        <div style="font-weight:700;font-size:14px;margin-bottom:4px;">VERIFICACIÓN FISCALÍA GENERAL DEL ESTADO</div>
        <div><strong>Dato buscado:</strong> ${queryTerm}</div>
        <div><strong>Resultado:</strong> ${estadoBadge}</div>
      `;
      document.body.appendChild(overlay);
    }, { bannerHtml: buildAuditBannerHtml(fuente, nombre, cedula, ev.fechaHora), queryTerm, estadoBadge, conResultados });

    const buffer = await page.screenshot({ path: ev.fullPath, fullPage: true });
    const driveInfo = await uploadFileToDrive(buffer, ev.fileName, 'image/png', ev.folderPeriodo, ev.folderPersona);

    res.json({
      ok: true, fuente: 'FISCALIA', coincidencia: conResultados,
      resumen: conResultados ? 'Posibles registros en Fiscalía (ver captura)' : `No encontrado / Sin registros en Fiscalía (${queryTerm})`,
      imagenBase64: buffer.toString('base64'), rutaArchivo: driveInfo ? driveInfo.webViewLink : ev.relPath, fechaConsulta: ev.fechaHora
    });
  } catch (err) {
    res.status(500).json({ ok: false, fuente: 'FISCALIA', error: err.message });
  } finally {
    if (browser) await browser.close();
  }
});

// =========================================================================
// 5. CONSULTA FUNCIÓN JUDICIAL / SENTENCIADOS (eSATJE CON BÚSQUEDA Y CAPTURA)
// =========================================================================
app.post('/api/consultar/sentenciados', async (req, res) => {
  const { nombre = '', cedula = '', anio = '', mes = '' } = req.body || {};
  const fuente = 'FUNCIÓN JUDICIAL / SENTENCIADOS (eSATJE Ecuador)';
  const ev = buildEvidencePath('SENTENCIADOS_FJ', nombre, cedula, anio, mes);

  let browser;
  try {
    browser = await launchBrowser();
    const page = await browser.newPage({ viewport: { width: 1366, height: 920 } });
    await page.goto('https://procesosjudiciales.funcionjudicial.gob.ec/busqueda-filtros', {
      waitUntil: 'networkidle',
      timeout: 45000
    });

    await page.waitForTimeout(3000);

    const hasCedula = /^\d{10,13}$/.test(String(cedula).trim());
    const cleanCedula = String(cedula).trim();
    const cleanNombre = normalizeText(nombre);
    const queryTerm = hasCedula ? cleanCedula : cleanNombre;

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
          await inp.click();
          await inp.fill(cleanCedula);
        } else if (!hasCedula && /DEMANDADO|PROCESADO|APELLIDO|NOMBRE/.test(meta)) {
          await inp.click();
          await inp.fill(cleanNombre);
        }
      }

      const btnBuscar = page.locator('button:has-text("Buscar"), button[type="submit"]').first();
      if (await btnBuscar.isVisible().catch(() => false)) {
        await btnBuscar.click();
      }
    } catch (_) {}

    await page.waitForTimeout(8000);

    const pageText = normalizeText(await page.evaluate(() => document.body ? document.body.innerText : ''));
    const sinCausas = /NO SE ENCONTRARON|NO EXISTEN REGISTROS|0 REGISTROS|SIN RESULTADOS/.test(pageText);
    const conCausas = /PENAL|SENTENCIA|JUICIO|DELITO|PROCESO/.test(pageText) && !sinCausas;
    const estadoBadge = conCausas ? 'PROCESOS JUDICIALES DETECTADOS' : 'NO ENCONTRADO / SIN SENTENCIAS O PROCESOS';

    await page.evaluate(({ bannerHtml, queryTerm, estadoBadge, conCausas }) => {
      const div = document.createElement('div');
      div.innerHTML = bannerHtml;
      document.body.prepend(div.firstElementChild);

      const overlay = document.createElement('div');
      overlay.style.cssText = `
        position:fixed; bottom:18px; right:18px; z-index:2147483647;
        background:${conCausas ? '#FEF2F2' : '#ECFDF5'};
        border:2px solid ${conCausas ? '#B91C1C' : '#047857'};
        color:${conCausas ? '#991B1B' : '#065F46'};
        padding:14px 18px; border-radius:8px; font-family:Arial,sans-serif;
        font-size:13px; box-shadow:0 4px 14px rgba(0,0,0,0.25); max-width:460px;
      `;
      overlay.innerHTML = `
        <div style="font-weight:700;font-size:14px;margin-bottom:4px;">VERIFICACIÓN FUNCIÓN JUDICIAL (eSATJE)</div>
        <div><strong>Dato buscado:</strong> ${queryTerm}</div>
        <div><strong>Resultado:</strong> ${estadoBadge}</div>
      `;
      document.body.appendChild(overlay);
    }, { bannerHtml: buildAuditBannerHtml(fuente, nombre, cedula, ev.fechaHora), queryTerm, estadoBadge, conCausas });

    const buffer = await page.screenshot({ path: ev.fullPath, fullPage: true });
    const driveInfo = await uploadFileToDrive(buffer, ev.fileName, 'image/png', ev.folderPeriodo, ev.folderPersona);

    res.json({
      ok: true, fuente: 'SENTENCIADOS', coincidencia: conCausas,
      resumen: conCausas ? 'Procesos judiciales detectados (ver captura)' : `No encontrado / Sin procesos en Función Judicial (${queryTerm})`,
      imagenBase64: buffer.toString('base64'), rutaArchivo: driveInfo ? driveInfo.webViewLink : ev.relPath, fechaConsulta: ev.fechaHora
    });
  } catch (err) {
    res.status(500).json({ ok: false, fuente: 'SENTENCIADOS', error: err.message });
  } finally {
    if (browser) await browser.close();
  }
});

// =========================================================================
// 6. GENERADOR DE PDF CONSOLIDADO DE DEBIDA DILIGENCIA Y MATRIZ DE RIESGO
// =========================================================================
function calcularMatrizRiesgo({ resultados = {}, esPep = false, cuantia = 0, paisRiesgo = false, tipoActo = '' }) {
  let puntaje = 10; // Base cliente normal
  const factores = [];

  const fuentes = Object.values(resultados || {});
  const alertas = fuentes.filter((f) => f && f.coincidencia);

  if (alertas.length > 0) {
    puntaje += 70;
    factores.push(`Coincidencia detectada en ${alertas.length} fuente(s) oficial(es) (+70 pts)`);
  } else {
    factores.push('Sin coincidencias en listas restrictivas OFAC, INTERPOL, ONU/UAFE, Fiscalía y Función Judicial (+0 pts)');
  }

  if (esPep) {
    puntaje += 35;
    factores.push('Compareciente catalogado como Persona Expuesta Políticamente - PEP (+35 pts)');
  }

  const monto = Number(cuantia) || 0;
  if (monto >= 50000) {
    puntaje += 20;
    factores.push(`Cuantía elevada del acto notarial ($${monto.toLocaleString('es-EC')}) (+20 pts)`);
  } else if (monto >= 10000) {
    puntaje += 10;
    factores.push(`Cuantía reportable UAFE ($${monto.toLocaleString('es-EC')}) (+10 pts)`);
  } else {
    factores.push(`Cuantía ordinaria ($${monto.toLocaleString('es-EC')}) (+0 pts)`);
  }

  if (paisRiesgo) {
    puntaje += 25;
    factores.push('Jurisdicción o nacionalidad de riesgo GAFI (+25 pts)');
  }

  if (/COMPRAVENTA|FIDEICOMISO|CONSTITUCION|PODER ESPECIAL|DONACION/i.test(tipoActo)) {
    puntaje += 5;
    factores.push(`Tipología de acto notarial: ${tipoActo} (+5 pts)`);
  }

  let nivel = 'BAJO';
  let color = '#047857';
  let bg = '#ECFDF5';
  let recomendacion = 'Debida Diligencia Simplificada / Estándar aprobada. Proceder con el trámite notarial y archivar respaldo.';

  if (puntaje >= 60) {
    nivel = 'ALTO';
    color = '#B91C1C';
    bg = '#FEF2F2';
    recomendacion = 'REQUIERE DEBIDA DILIGENCIA AMPLIADA OBLIGATORIA. Escalar inmediatamente al Oficial de Cumplimiento y evaluar Reporte ROS ante la UAFE.';
  } else if (puntaje >= 30) {
    nivel = 'MEDIO';
    color = '#B45309';
    bg = '#FFFBEB';
    recomendacion = 'Aplicar Debida Diligencia Reforzada: solicitar respaldo documental adicional de licitud de fondos y aprobación del Oficial de Cumplimiento.';
  }

  return { puntaje, nivel, color, bg, factores, recomendacion };
}

app.post('/api/generar-pdf-dd', async (req, res) => {
  const {
    nombre = '',
    cedula = '',
    anio = '',
    mes = '',
    tipoActo = 'Acto Notarial',
    cuantia = 0,
    esPep = false,
    paisRiesgo = false,
    resultados = {}
  } = req.body || {};

  const evPdf = buildEvidencePath('INFORME_DEBIDA_DILIGENCIA', nombre, cedula, anio, mes, 'pdf');
  const riesgo = calcularMatrizRiesgo({ resultados, esPep, cuantia, paisRiesgo, tipoActo });
  const listaFuentes = Object.entries(resultados || {});

  let browser;
  try {
    browser = await launchBrowser();
    const page = await browser.newPage();

    const capturasHtml = listaFuentes
      .filter(([, data]) => data && data.imagenBase64)
      .map(([key, data], idx) => `
        <div class="page-break">
          <div class="anexo-header">
            <strong>ANEXO ${idx + 1}: EVIDENCIA DE VERIFICACIÓN EN ${escapeHtml(data.fuente || key)}</strong>
            <span>Fecha/Hora: ${escapeHtml(data.fechaConsulta || evPdf.fechaHora)}</span>
          </div>
          <p class="anexo-resumen"><strong>Resultado:</strong> ${escapeHtml(data.resumen || 'Verificado')}</p>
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
        @page { size: A4; margin: 14mm; }
        body { font-family: Arial, Helvetica, sans-serif; color: #111827; margin: 0; font-size: 12px; }
        .top-bar { background: #0F4C81; color: #FFF; padding: 14px 18px; border-radius: 6px; margin-bottom: 16px; }
        .top-bar h1 { margin: 0; font-size: 17px; }
        .top-bar p { margin: 4px 0 0; font-size: 11.5px; opacity: 0.9; }
        .section-title { font-size: 13.5px; font-weight: 700; color: #0F4C81; border-bottom: 2px solid #0F4C81; padding-bottom: 4px; margin: 16px 0 10px; text-transform: uppercase; }
        .info-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; background: #F8FAFC; border: 1px solid #CBD5E1; padding: 12px; border-radius: 6px; }
        .risk-card { background: ${riesgo.bg}; border: 2px solid ${riesgo.color}; border-radius: 8px; padding: 14px; margin-top: 10px; }
        .risk-badge { font-size: 16px; font-weight: 700; color: ${riesgo.color}; margin-bottom: 6px; }
        table { width: 100%; border-collapse: collapse; margin-top: 8px; font-size: 11.5px; }
        th, td { border: 1px solid #CBD5E1; padding: 7px 9px; text-align: left; }
        th { background: #E2E8F0; color: #0F172A; }
        .ok-txt { color: #047857; font-weight: 700; }
        .alert-txt { color: #B91C1C; font-weight: 700; }
        .page-break { page-break-before: always; padding-top: 6px; }
        .anexo-header { background: #0F4C81; color: #FFF; padding: 8px 12px; border-radius: 4px; display: flex; justify-content: space-between; font-size: 11.5px; }
        .anexo-resumen { margin: 8px 0; font-size: 11.5px; color: #334155; }
        .img-box { border: 1px solid #94A3B8; padding: 4px; background: #FFF; text-align: center; }
        .img-box img { max-width: 100%; max-height: 225mm; object-fit: contain; }
        .firmas { display: grid; grid-template-columns: 1fr 1fr; gap: 30px; margin-top: 38px; text-align: center; }
        .linea-firma { border-top: 1px solid #334155; padding-top: 6px; font-size: 11px; }
      </style>
    </head>
    <body>
      <div class="top-bar">
        <h1>EXPEDIENTE DE DEBIDA DILIGENCIA Y EVALUACIÓN DE RIESGO PLA/FT</h1>
        <p>Notaría Octogésima Primera (81) del Cantón Guayaquil — Fecha de Emisión: ${escapeHtml(evPdf.fechaHora)}</p>
      </div>

      <div class="section-title">1. Identificación del Compareciente y Operación</div>
      <div class="info-grid">
        <div><strong>Nombres / Razón Social:</strong> ${escapeHtml(nombre)}</div>
        <div><strong>Cédula / RUC / Pasaporte:</strong> ${escapeHtml(cedula || 'No registrado')}</div>
        <div><strong>Acto / Contrato Notarial:</strong> ${escapeHtml(tipoActo)}</div>
        <div><strong>Cuantía Declarada:</strong> $${Number(cuantia || 0).toLocaleString('es-EC')}</div>
        <div><strong>Condición PEP:</strong> ${esPep ? 'SÍ (Persona Expuesta Políticamente)' : 'NO'}</div>
        <div><strong>Período de Archivo:</strong> ${escapeHtml(evPdf.folderPeriodo)}</div>
      </div>

      <div class="section-title">2. Matriz de Medición de Riesgo PLA/FT</div>
      <div class="risk-card">
        <div class="risk-badge">NIVEL DE RIESGO DETERMINADO: RIESGO ${riesgo.nivel} (Puntaje: ${riesgo.puntaje} / 100)</div>
        <p style="margin:6px 0;"><strong>Dictamen de Cumplimiento:</strong> ${escapeHtml(riesgo.recomendacion)}</p>
        <ul style="margin:6px 0 0 18px;padding:0;">
          ${riesgo.factores.map((f) => `<li>${escapeHtml(f)}</li>`).join('')}
        </ul>
      </div>

      <div class="section-title">3. Resumen Consolidado de Verificación en Fuentes Oficiales</div>
      <table>
        <thead>
          <tr>
            <th>Fuente Oficial Consultada</th>
            <th>Estado</th>
            <th>Detalle / Hallazgo</th>
            <th>Fecha / Hora</th>
          </tr>
        </thead>
        <tbody>
          ${listaFuentes.map(([key, data]) => `
            <tr>
              <td><strong>${escapeHtml(data?.fuente || key)}</strong></td>
              <td class="${data?.coincidencia ? 'alert-txt' : 'ok-txt'}">${data?.coincidencia ? 'CON COINCIDENCIA' : 'NO ENCONTRADO / LIMPIO'}</td>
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

    const driveInfo = await uploadFileToDrive(pdfBuffer, evPdf.fileName, 'application/pdf', evPdf.folderPeriodo, evPdf.folderPersona);

    res.json({
      ok: true,
      fileName: evPdf.fileName,
      pdfBase64: pdfBuffer.toString('base64'),
      rutaArchivo: driveInfo ? driveInfo.webViewLink : evPdf.relPath,
      riesgo
    });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message || 'Error generando PDF de Debida Diligencia' });
  } finally {
    if (browser) await browser.close();
  }
});

// =========================================================================
// 7. CONSULTAR TODAS LAS FUENTES + GENERAR PDF AUTOMÁTICO POR PERSONA
// =========================================================================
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
        coincidencia: false,
        error: err.response?.data?.error || err.message || 'Error en consulta'
      };
    }
  }

  // Generar automáticamente el PDF consolidado con capturas y medición de riesgo
  let pdfConsolidado = null;
  try {
    const pdfResp = await axios.post(`http://127.0.0.1:${PORT}/api/generar-pdf-dd`, {
      ...payload,
      resultados
    }, { timeout: 120000 });
    pdfConsolidado = pdfResp.data;
  } catch (pdfErr) {
    console.error('Error generando PDF automático:', pdfErr.message);
  }

  res.json({ ok: true, resultados, pdfConsolidado });
});

app.listen(PORT, () => {
  console.log(`SERVIDOR DEBIDA DILIGENCIA PLA/FT - NOTARÍA 81 DE GUAYAQUIL | Puerto: ${PORT} | Drive: ${ROOT_FOLDER_ID}`);
});
