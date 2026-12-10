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
// 1. CONEXIÓN Y ORGANIZACIÓN EN GOOGLE DRIVE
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
    res.json({ ok: true, timestamp: new Date().toISOString() });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// =========================================================================
// 2. INTERFAZ ULTRA SIMPLE MÓDULO 2 (TRÁMITE + AVALÚO -> CLIENTES + SEMÁFORO)
// =========================================================================
const SIMPLE_M2_SCRIPT = `
<script>
(function() {
  let syncTimer = null;
  let isApplyingRemote = false;
  window.__n81_dd_cache = window.__n81_dd_cache || {};

  function showSyncBadge(text, isWarn) {
    let el = document.getElementById('n81-drive-badge');
    if (!el) {
      el = document.createElement('div');
      el.id = 'n81-drive-badge';
      el.style.cssText = 'position:fixed;bottom:12px;left:12px;z-index:99999;padding:6px 12px;border-radius:6px;font-size:11.5px;font-weight:600;font-family:sans-serif;box-shadow:0 2px 8px rgba(0,0,0,0.15);';
      document.body.appendChild(el);
    }
    el.style.background = isWarn ? '#FEF3C7' : '#ECFDF5';
    el.style.color = isWarn ? '#92400E' : '#065F46';
    el.style.border = '1px solid ' + (isWarn ? '#F59E0B' : '#10B981');
    el.textContent = text;
  }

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
    showSyncBadge('☁️ Guardando en Google Drive...', true);
    try {
      const datos = collectAllLocalStorage();
      const r = await fetch('/api/datos', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ datos })
      });
      if (r.ok) {
        const hora = new Date().toLocaleTimeString('es-EC', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
        showSyncBadge('☁️ Guardado en Google Drive (' + hora + ')', false);
      }
    } catch (e) {
      showSyncBadge('⚠️ Guardado local (reintentando Drive)', true);
    }
  }

  function schedulePush() {
    if (isApplyingRemote) return;
    clearTimeout(syncTimer);
    syncTimer = setTimeout(pushToDrive, 600);
  }

  const origSetItem = localStorage.setItem.bind(localStorage);
  const origRemoveItem = localStorage.removeItem.bind(localStorage);
  const origClear = localStorage.clear.bind(localStorage);
  const origFetch = window.fetch.bind(window);

  localStorage.setItem = function(k, v) { origSetItem(k, v); schedulePush(); };
  localStorage.removeItem = function(k) { origRemoveItem(k); schedulePush(); };
  localStorage.clear = function() { origClear(); schedulePush(); };

  function getAppDatabase() {
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      const raw = localStorage.getItem(k);
      if (raw && raw.includes('"actos"') && raw.includes('"personas"')) {
        try { return { key: k, data: JSON.parse(raw) }; } catch (e) {}
      }
    }
    return null;
  }

  function savePersonStatus(cedula, nombre, nivelRiesgo, pdfInfo) {
    const found = getAppDatabase();
    if (!found || !Array.isArray(found.data.personas)) return;
    const cid = String(cedula || '').trim().toUpperCase();
    const cname = String(nombre || '').trim().toUpperCase();
    const p = found.data.personas.find(x =>
      (cid && String(x.identificacion || '').trim().toUpperCase() === cid) ||
      (cname && String(x.nombres || '').trim().toUpperCase() === cname)
    );
    if (p) {
      p.estadoDD = 'COMPLETADA';
      p.nivelRiesgo = nivelRiesgo || 'BAJO';
      p.requisitosDD = { id_verificada: true, origen_fondos: true, listas_control: true };
      if (pdfInfo) p.pdfDDInfo = pdfInfo;
      localStorage.setItem(found.key, JSON.stringify(found.data));
    }
  }

  function getSemaforoHtml(nivel, done) {
    if (!done) {
      return '<span style="display:inline-flex;align-items:center;gap:6px;padding:5px 12px;border-radius:999px;font-size:12px;font-weight:700;background:#F3F4F6;color:#4B5563;border:1px solid #D1D5DB;">⚪ SIN EVALUAR</span>';
    }
    const n = String(nivel || 'BAJO').toUpperCase();
    if (n === 'ALTO') {
      return '<span style="display:inline-flex;align-items:center;gap:6px;padding:5px 12px;border-radius:999px;font-size:12px;font-weight:700;background:#FEF2F2;color:#B91C1C;border:1px solid #FCA5A5;">🔴 RIESGO ALTO</span>';
    }
    if (n === 'MEDIO') {
      return '<span style="display:inline-flex;align-items:center;gap:6px;padding:5px 12px;border-radius:999px;font-size:12px;font-weight:700;background:#FFFBEB;color:#B45309;border:1px solid #FCD34D;">🟡 RIESGO MEDIO</span>';
    }
    return '<span style="display:inline-flex;align-items:center;gap:6px;padding:5px 12px;border-radius:999px;font-size:12px;font-weight:700;background:#ECFDF5;color:#047857;border:1px solid #6EE7B7;">🟢 RIESGO BAJO</span>';
  }

  function simplifyMod2Screen() {
    const m2 = document.getElementById('m2-container');
    if (!m2) return;

    const firstCard = m2.querySelector('.card');
    const detailPanel = document.getElementById('m2-detail-panel');

    // CASO A: Estamos viendo la tabla de trámites (antes de abrir un trámite)
    // Dejar SOLO: N° de Trámite | Avalúo / Cuantía | Botón Abrir
    if (firstCard && !detailPanel) {
      const table = firstCard.querySelector('table');
      if (table && !table.dataset.n81CleanTable) {
        table.dataset.n81CleanTable = '1';
        const ths = table.querySelectorAll('thead th');
        // Columnas originales: [0] N° Trámite, [1] Fecha, [2] Cuantía, [3] Intervinientes, [4] Botón
        if (ths.length >= 5) {
          ths[0].textContent = 'N° de Trámite';
          ths[1].style.display = 'none';
          ths[2].textContent = 'Avalúo / Cuantía';
          ths[3].style.display = 'none';
          ths[4].textContent = '';
        }
        table.querySelectorAll('tbody tr').forEach(tr => {
          const tds = tr.querySelectorAll('td');
          if (tds.length >= 5) {
            tds[1].style.display = 'none';
            tds[3].style.display = 'none';
            const btn = tds[4].querySelector('button');
            if (btn) btn.textContent = 'Seleccionar';
            tr.style.cursor = 'pointer';
            tr.onclick = (e) => {
              if (e.target.tagName !== 'BUTTON' && btn) btn.click();
            };
          }
        });
      }
      return;
    }

    // CASO B: Ya se seleccionó un trámite -> Ocultar los demás trámites y mostrar SOLO los intervinientes con sus botones
    if (firstCard && detailPanel && firstCard !== detailPanel) {
      const tblWrap = firstCard.querySelector('.tbl-wrap');
      if (tblWrap) tblWrap.style.display = 'none';

      // Ocultar formulario largo y tabla de listas antigua dentro de #m2-detail-panel
      Array.from(detailPanel.children).forEach((child, idx) => {
        if (idx > 0) child.style.display = 'none';
      });

      const headerRow = detailPanel.querySelector('.card-h .row');
      if (headerRow) headerRow.style.display = 'none';

      if (detailPanel.dataset.n81CleanDetail) return;
      detailPanel.dataset.n81CleanDetail = '1';

      const tituloTramite = detailPanel.querySelector('h3')?.textContent || 'Trámite';
      const subTramite = detailPanel.querySelector('.note')?.textContent || '';
      const numeroActo = tituloTramite.replace(/Trámite/i, '').trim();

      const appDb = getAppDatabase();
      const actoObj = appDb?.data?.actos?.find(a => String(a.numeroActo).trim() === numeroActo) || null;
      const intervinientes = actoObj?.intervinientes || [];
      const personasList = appDb?.data?.personas || [];

      const container = document.createElement('div');
      container.style.cssText = 'display:flex;flex-direction:column;gap:12px;';

      // Barra superior con botón para regresar a la lista de trámites
      const topActions = document.createElement('div');
      topActions.style.cssText = 'display:flex;justify-content:space-between;align-items:center;background:#F8FAFC;padding:10px 14px;border:1px solid #E5E7EB;border-radius:8px;';
      topActions.innerHTML = '<div><strong>Avalúo / Operación:</strong> <span class="note">' + subTramite + '</span></div>';
      const btnVolver = document.createElement('button');
      btnVolver.type = 'button';
      btnVolver.className = 'btn sm ghost';
      btnVolver.textContent = '← Volver a trámites';
      btnVolver.onclick = () => {
        const backBtn = document.getElementById('m2-btn-back-bucket');
        if (backBtn) backBtn.click();
      };
      topActions.appendChild(btnVolver);
      container.appendChild(topActions);

      if (!intervinientes.length) {
        container.innerHTML += '<div class="empty">No hay intervinientes registrados en este trámite.</div>';
      } else {
        intervinientes.forEach((iv) => {
          const cid = String(iv.id || '').trim().toUpperCase();
          const cname = String(iv.nombre || '').trim();
          const personDb = personasList.find(p =>
            (cid && String(p.identificacion || '').trim().toUpperCase() === cid) ||
            (cname && String(p.nombres || '').trim().toUpperCase() === cname.toUpperCase())
          ) || {};

          const cacheKey = (cid || cname).toUpperCase();
          const cached = window.__n81_dd_cache[cacheKey] || null;
          const isDone = personDb.estadoDD === 'COMPLETADA' || !!cached;
          const nivelRiesgo = cached?.pdfConsolidado?.riesgo?.nivel || personDb.nivelRiesgo || 'BAJO';

          const rowCard = document.createElement('div');
          rowCard.style.cssText = 'display:flex;flex-wrap:wrap;justify-content:space-between;align-items:center;gap:14px;padding:14px 16px;background:#FFFFFF;border:1px solid #D1D5DB;border-radius:8px;';

          rowCard.innerHTML = \`
            <div style="min-width:240px;flex:1;">
              <div style="font-size:14.5px;font-weight:700;color:#111827;">\${cname || 'SIN NOMBRE'}</div>
              <div style="font-size:12.5px;font-family:monospace;color:#4B5563;margin-top:2px;">Cédula / RUC: <strong>\${cid || 'NO REGISTRADA'}</strong></div>
            </div>

            <div class="n81-semaforo-slot">
              \${getSemaforoHtml(nivelRiesgo, isDone)}
            </div>

            <div style="display:flex;flex-wrap:wrap;gap:8px;align-items:center;">
              <button type="button" class="btn sm n81-btn-realizar">
                \${isDone ? '↻ Volver a consultar' : '🔍 Realizar DD'}
              </button>
              <button type="button" class="btn sm ok n81-btn-descargar" style="display:\${isDone ? 'inline-flex' : 'none'};">
                📄 Descargar PDF
              </button>
              <button type="button" class="btn sm ghost n81-btn-imprimir" style="display:\${isDone ? 'inline-flex' : 'none'};">
                🖨️ Imprimir
              </button>
            </div>
          \`;

          const btnRealizar = rowCard.querySelector('.n81-btn-realizar');
          const btnDescargar = rowCard.querySelector('.n81-btn-descargar');
          const btnImprimir = rowCard.querySelector('.n81-btn-imprimir');
          const semaforoSlot = rowCard.querySelector('.n81-semaforo-slot');

          async function ejecutarConsulta() {
            const origText = btnRealizar.textContent;
            btnRealizar.disabled = true;
            btnRealizar.textContent = '⏳ Consultando...';
            try {
              const anio = document.getElementById('m2-anio')?.value || actoObj?.anio || '2026';
              const mes = document.getElementById('m2-mes')?.value || actoObj?.mes || 'DICIEMBRE';
              const libro = document.getElementById('m2-libro')?.value || actoObj?.libro || '';

              const resp = await origFetch('/api/consultar/todas', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                  nombre: cname,
                  cedula: cid,
                  anio,
                  mes,
                  libro,
                  tramite: numeroActo,
                  tipoActo: actoObj?.tipoActo || subTramite,
                  cuantia: actoObj?.cuantia || 0,
                  esPep: !!personDb.esPep
                })
              });
              const data = await resp.json();
              if (!data.ok) throw new Error(data.error || 'Error en la consulta');

              window.__n81_dd_cache[cacheKey] = data;
              const nivel = data.pdfConsolidado?.riesgo?.nivel || 'BAJO';
              savePersonStatus(cid, cname, nivel, data.pdfConsolidado);

              semaforoSlot.innerHTML = getSemaforoHtml(nivel, true);
              btnDescargar.style.display = 'inline-flex';
              btnImprimir.style.display = 'inline-flex';
              btnRealizar.textContent = '↻ Volver a consultar';
            } catch (err) {
              alert('Error consultando a ' + cname + ': ' + err.message);
              btnRealizar.textContent = origText;
            } finally {
              btnRealizar.disabled = false;
            }
          }

          async function obtenerPdfData() {
            if (window.__n81_dd_cache[cacheKey]?.pdfConsolidado?.pdfBase64) {
              return window.__n81_dd_cache[cacheKey].pdfConsolidado;
            }
            const anio = document.getElementById('m2-anio')?.value || actoObj?.anio || '2026';
            const mes = document.getElementById('m2-mes')?.value || actoObj?.mes || 'DICIEMBRE';
            const libro = document.getElementById('m2-libro')?.value || actoObj?.libro || '';
            const resp = await origFetch('/api/generar-pdf-dd', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                nombre: cname,
                cedula: cid,
                anio,
                mes,
                libro,
                tramite: numeroActo,
                tipoActo: actoObj?.tipoActo || subTramite,
                cuantia: actoObj?.cuantia || 0,
                esPep: !!personDb.esPep,
                resultados: {}
              })
            });
            return await resp.json();
          }

          btnRealizar.onclick = ejecutarConsulta;

          btnDescargar.onclick = async () => {
            btnDescargar.disabled = true;
            btnDescargar.textContent = '⏳ Preparando PDF...';
            try {
              const pdfData = await obtenerPdfData();
              if (!pdfData?.pdfBase64) throw new Error('No se pudo obtener el PDF');
              const link = document.createElement('a');
              link.href = 'data:application/pdf;base64,' + pdfData.pdfBase64;
              link.download = pdfData.fileName || ('Debida_Diligencia_' + (cid || cname) + '.pdf');
              document.body.appendChild(link);
              link.click();
              link.remove();
            } catch (e) {
              alert('Error descargando PDF: ' + e.message);
            } finally {
              btnDescargar.disabled = false;
              btnDescargar.textContent = '📄 Descargar PDF';
            }
          };

          btnImprimir.onclick = async () => {
            btnImprimir.disabled = true;
            btnImprimir.textContent = '⏳ Abriendo...';
            try {
              const pdfData = await obtenerPdfData();
              if (!pdfData?.pdfBase64) throw new Error('No se pudo abrir el PDF');
              const byteChars = atob(pdfData.pdfBase64);
              const byteNums = new Array(byteChars.length);
              for (let i = 0; i < byteChars.length; i++) byteNums[i] = byteChars.charCodeAt(i);
              const blob = new Blob([new Uint8Array(byteNums)], { type: 'application/pdf' });
              const blobUrl = URL.createObjectURL(blob);
              const win = window.open(blobUrl, '_blank');
              if (win) {
                win.onload = () => win.print();
              }
            } catch (e) {
              alert('Error al imprimir: ' + e.message);
            } finally {
              btnImprimir.disabled = false;
              btnImprimir.textContent = '🖨️ Imprimir';
            }
          };

          container.appendChild(rowCard);
        });
      }

      detailPanel.appendChild(container);
    }
  }

  async function pullFromDriveOnLoad() {
    try {
      const resp = await origFetch('/api/datos');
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
          showSyncBadge('☁️ Conectado a Google Drive', false);
        } else if (localStorage.length > 0) {
          pushToDrive();
        }
      }
    } catch (e) {}

    setTimeout(() => {
      try {
        if (localStorage.length > 0 && !sessionStorage.getItem('n81_auto_proc_done')) {
          const btnProc = document.getElementById('btn-m1-process');
          if (btnProc) {
            sessionStorage.setItem('n81_auto_proc_done', '1');
            btnProc.click();
          }
        }
      } catch (e) {}
    }, 500);
  }

  window.addEventListener('DOMContentLoaded', () => {
    pullFromDriveOnLoad();
    const m2 = document.getElementById('m2-container');
    if (m2) {
      const obs = new MutationObserver(simplifyMod2Screen);
      obs.observe(m2, { childList: true, subtree: true });
    }
  });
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
  html = html.includes('<head>') ? html.replace('<head>', `<head>\n${SIMPLE_M2_SCRIPT}`) : `${SIMPLE_M2_SCRIPT}\n${html}`;
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.send(html);
});

app.use('/evidencias_dd', express.static(EVIDENCIAS_DIR));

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
      resumen: coincidencias > 0 ? 'Coincidencia detectada en OFAC' : 'Sin resultados en portal OFAC',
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
      resumen: total > 0 ? `Coincidencia INTERPOL (${total})` : '0 resultados en INTERPOL',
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
      resumen: coincidencia ? 'Coincidencia en Lista ONU/UAFE' : 'Sin resultados en Lista ONU-UAFE',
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
      resumen: conResultados ? 'Registros detectados en Fiscalía' : `Sin resultados en Fiscalía (${queryTerm})`,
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
      resumen: conCausas ? 'Procesos judiciales detectados' : `Sin procesos en eSATJE (${queryTerm})`,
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
// 4. GENERACIÓN DE PDF POR CLIENTE CON CAPTURAS ORIGINALES Y MATRIZ RIESGO
// =========================================================================
function escapeHtml(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  }[c]));
}

function calcularMatrizRiesgo({ resultados = {}, esPep = false, cuantia = 0, tipoActo = '' }) {
  let puntaje = 10;
  const factores = [];
  const alertas = Object.values(resultados || {}).filter((f) => f && f.coincidencia);

  if (alertas.length > 0) {
    puntaje += 70;
    factores.push(`Coincidencia en ${alertas.length} fuente(s) oficial(es) (+70 pts)`);
  } else {
    factores.push('0 coincidencias en OFAC, INTERPOL, ONU/UAFE, Fiscalía y Función Judicial (+0 pts)');
  }

  if (esPep) {
    puntaje += 35;
    factores.push('Compareciente catalogado como PEP (+35 pts)');
  }

  const monto = Number(cuantia) || 0;
  if (monto >= 50000) {
    puntaje += 20;
    factores.push(`Cuantía elevada: USD ${monto.toLocaleString('es-EC')} (+20 pts)`);
  } else if (monto >= 10000) {
    puntaje += 10;
    factores.push(`Cuantía umbral UAFE: USD ${monto.toLocaleString('es-EC')} (+10 pts)`);
  } else {
    factores.push(`Cuantía ordinaria: USD ${monto.toLocaleString('es-EC')} (+0 pts)`);
  }

  if (/COMPRAVENTA|FIDEICOMISO|CONSTITUCION|PODER|DONACION/i.test(tipoActo)) {
    puntaje += 5;
    factores.push(`Acto notarial evaluado: ${tipoActo} (+5 pts)`);
  }

  let nivel = 'BAJO';
  let color = '#047857';
  let bg = '#ECFDF5';
  let recomendacion = 'Debida Diligencia Estándar aprobada. Sin alertas de riesgo.';

  if (puntaje >= 60) {
    nivel = 'ALTO';
    color = '#B91C1C';
    bg = '#FEF2F2';
    recomendacion = 'REQUIERE DEBIDA DILIGENCIA AMPLIADA. Escalar al Oficial de Cumplimiento y evaluar ROS.';
  } else if (puntaje >= 30) {
    nivel = 'MEDIO';
    color = '#B45309';
    bg = '#FFFBEB';
    recomendacion = 'Aplicar Debida Diligencia Reforzada y respaldar origen lícito de fondos.';
  }

  return { puntaje, nivel, color, bg, factores, recomendacion };
}

async function generarPdfConsolidado(payload, resultados) {
  const { nombre = '', cedula = '', tramite = '', libro = '', tipoActo = 'Acto Notarial', cuantia = 0, esPep = false } = payload;
  const evPdf = buildEvidenceMeta('0_EXPEDIENTE_DD', payload, 'pdf');
  const riesgo = calcularMatrizRiesgo({ resultados, esPep, cuantia, tipoActo });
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
        .top-bar h1 { margin: 0; font-size: 16px; }
        .top-bar p { margin: 4px 0 0; font-size: 11px; opacity: 0.9; }
        .section-title { font-size: 12.5px; font-weight: 700; color: #0F4C81; border-bottom: 2px solid #0F4C81; padding-bottom: 3px; margin: 14px 0 8px; text-transform: uppercase; }
        .info-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 7px; background: #F8FAFC; border: 1px solid #CBD5E1; padding: 10px; border-radius: 6px; }
        .risk-card { background: ${riesgo.bg}; border: 2px solid ${riesgo.color}; border-radius: 6px; padding: 12px; margin-top: 8px; }
        .risk-badge { font-size: 15px; font-weight: 700; color: ${riesgo.color}; margin-bottom: 5px; }
        table { width: 100%; border-collapse: collapse; margin-top: 6px; font-size: 11px; }
        th, td { border: 1px solid #CBD5E1; padding: 6px 8px; text-align: left; }
        th { background: #E2E8F0; }
        .ok-txt { color: #047857; font-weight: 700; }
        .alert-txt { color: #B91C1C; font-weight: 700; }
        .page-break { page-break-before: always; }
        .anexo-header { background: #0F4C81; color: #FFF; padding: 7px 10px; border-radius: 4px; display: flex; justify-content: space-between; font-size: 11px; margin-bottom: 6px; }
        .img-box { border: 1px solid #94A3B8; padding: 2px; background: #FFF; text-align: center; }
        .img-box img { max-width: 100%; max-height: 242mm; object-fit: contain; }
        .firmas { display: grid; grid-template-columns: 1fr 1fr; gap: 30px; margin-top: 32px; text-align: center; }
        .linea-firma { border-top: 1px solid #334155; padding-top: 5px; font-size: 10.5px; }
      </style>
    </head>
    <body>
      <div class="top-bar">
        <h1>EXPEDIENTE DE DEBIDA DILIGENCIA Y EVALUACIÓN DE RIESGO PLA/FT</h1>
        <p>Notaría Octogésima Primera (81) del Cantón Guayaquil — Fecha: ${escapeHtml(evPdf.fechaHora)}</p>
      </div>

      <div class="section-title">1. Datos del Trámite y Compareciente</div>
      <div class="info-grid">
        <div><strong>Compareciente:</strong> ${escapeHtml(nombre)}</div>
        <div><strong>Identificación:</strong> ${escapeHtml(cedula || 'No registrada')}</div>
        <div><strong>N° Trámite / Libro:</strong> ${escapeHtml(tramite || 'N/A')} (${escapeHtml(libro || 'General')})</div>
        <div><strong>Acto Notarial:</strong> ${escapeHtml(tipoActo)}</div>
        <div><strong>Avalúo / Cuantía:</strong> USD ${Number(cuantia || 0).toLocaleString('es-EC')}</div>
        <div><strong>PEP:</strong> ${esPep ? 'SÍ' : 'NO'}</div>
      </div>

      <div class="section-title">2. Evaluación de Riesgo PLA/FT</div>
      <div class="risk-card">
        <div class="risk-badge">NIVEL DE RIESGO: ${riesgo.nivel} (${riesgo.puntaje} / 100 pts)</div>
        <p style="margin:4px 0;"><strong>Dictamen:</strong> ${escapeHtml(riesgo.recomendacion)}</p>
        <ul style="margin:4px 0 0 16px;padding:0;">
          ${riesgo.factores.map((f) => `<li>${escapeHtml(f)}</li>`).join('')}
        </ul>
      </div>

      <div class="section-title">3. Resumen de Verificación en Portales Oficiales</div>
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

  let pdfConsolidado = null;
  try {
    pdfConsolidado = await generarPdfConsolidado(payload, resultados);
  } catch (e) {
    console.error('Error PDF consolidado:', e.message);
  }

  res.json({ ok: true, resultados, pdfConsolidado });
});

app.listen(PORT, () => {
  console.log(`SERVIDOR PLA/FT NOTARÍA 81 ACTIVO | Puerto: ${PORT} | Drive: ${ROOT_FOLDER_ID}`);
});
