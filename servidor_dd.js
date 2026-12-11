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
