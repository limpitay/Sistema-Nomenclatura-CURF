const express = require('express');
const db = require('../db');
const redis = require('../redis');
const auth = require('../middleware/auth');
const { nextAvailableNumber } = require('../utils/nextNumber');
const { TIPOS_EN_AD, TIPOS_GLOBALES_EN_AD, patronAD, numerosDesdeNombres } = require('../utils/hostnameAD');
const { equipoEnAD, nombresEquiposAD } = require('../ldap');
const { parseCam, estadoCamaras, reservarCamara, anularCamara } = require('../hikcentral');

const router = express.Router();
const LOCK_TTL = 180; // segundos — 3 minutos
const MAX_HOSTNAME = 15; // límite de Windows para el nombre de equipo (NetBIOS)
const pad = (n) => String(n).padStart(2, '0');

// Tipos que por ahora no se pueden generar: no aparecen en el catálogo y la API
// los rechaza. Para habilitarlos de nuevo, sacarlos de la lista.
const TIPOS_DESHABILITADOS = ['FID'];
const TIPO_DESHABILITADO = { error: 'Este tipo de dispositivo está deshabilitado' };

// Las cámaras (CAM) no se numeran acá: el próximo libre lo decide HikCentral,
// que ve los hostnames cargados en los NVR y las reservas (ver hikcentral.js).
// Si HikCentral no responde no se sugiere ni se reserva nada.
async function proximoCam(edificioId) {
  const edif = await db.query('SELECT code FROM buildings WHERE id = $1', [edificioId]);
  const code = edif.rows[0]?.code;
  const estado = await estadoCamaras();
  const b = estado.buildings.find(x => x.code === code);
  if (!b) {
    const err = new Error(`El panel de Cámaras no numera cámaras de ${code || 'este edificio'}`);
    err.status = 400;
    throw err;
  }
  return { next: b.nextNumber, unreachable: estado.unreachableNvrs || [] };
}

// Números ya usados en el AD por equipos que comparten contador con el que se
// está generando (aunque no se hayan creado desde este sistema).
async function numerosUsadosEnAD(tipoCode, edificioId, sectorId) {
  const [edif, sector, pisos, edificios] = await Promise.all([
    db.query('SELECT code FROM buildings WHERE id = $1', [edificioId]),
    sectorId ? db.query('SELECT code FROM sectors WHERE id = $1', [sectorId]) : { rows: [] },
    TIPOS_GLOBALES_EN_AD.includes(tipoCode)
      ? db.query('SELECT DISTINCT code FROM floors')                              // TT/LL: cualquier piso
      : db.query('SELECT code FROM floors WHERE building_id = $1', [edificioId]), // PC/NB: pisos del edificio
    db.query('SELECT code FROM buildings'),
  ]);

  const patron = patronAD({
    tipo: tipoCode,
    edificio: edif.rows[0]?.code,
    sector: sector.rows[0]?.code,
    pisos: pisos.rows.map(r => r.code),
    edificios: edificios.rows.map(r => r.code),
  });
  if (!patron) return [];

  return numerosDesdeNombres(await nombresEquiposAD(patron.partes), patron.regex);
}

// Mapa entre los nombres de estado que usa el front (español) y los
// que están cargados en nomenclature_states (inglés) — reflejan los 6 estados reales de la DB
const ESTADO_TO_STATE = {
  generado:   'generated',
  reasignado: 'reassigned',
  baja:       'decommissioned',
};

// ═══════════════════════════════════════════════════════════════
// ENDPOINTS DE CATÁLOGOS (para los desplegables del Builder)
// ═══════════════════════════════════════════════════════════════

// GET /api/nomenclatures/catalogs/buildings
router.get('/catalogs/buildings', async (req, res) => {
  try {
    const result = await db.query('SELECT id, code, name FROM buildings ORDER BY name ASC');
    res.json(result.rows);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Error al obtener edificios' });
  }
});

// GET /api/nomenclatures/catalogs/device-types
router.get('/catalogs/device-types', async (req, res) => {
  try {
    const result = await db.query(
      'SELECT id, code, name FROM device_types WHERE code <> ALL($1) ORDER BY name ASC',
      [TIPOS_DESHABILITADOS]
    );
    res.json(result.rows);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Error al obtener tipos de dispositivo' });
  }
});

// GET /api/nomenclatures/catalogs/floors/:buildingId
router.get('/catalogs/floors/:buildingId', async (req, res) => {
  try {
    const { buildingId } = req.params;
    const result = await db.query(
      'SELECT id, code, number, name FROM floors WHERE building_id = $1 ORDER BY number ASC',
      [buildingId]
    );
    res.json(result.rows);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Error al obtener pisos' });
  }
});

// GET /api/nomenclatures/catalogs/sectors
// Catálogo global: todos los sectores, sin depender de piso/edificio
router.get('/catalogs/sectors', async (req, res) => {
  try {
    const result = await db.query('SELECT id, code, name, description FROM sectors ORDER BY name ASC');
    res.json(result.rows);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Error al obtener sectores' });
  }
});

// ═══════════════════════════════════════════════════════════════
// ENDPOINTS CON AUTENTICACIÓN
// ═══════════════════════════════════════════════════════════════

// ── GET /api/nomenclatures ──────────────────────────────────
// Lista todos los nomenclatures (con filtros opcionales)
router.get('/', auth, async (req, res) => {
  try {
    const { tipo, edificio, estado, search } = req.query;
    let query  = `
      SELECT n.*, b.name as building_name, dt.name as device_type_name,
             s.name as sector_name, f.name as floor_name, ns.state as state_name,
             u.nombre as creador_nombre -- Traemos el nombre del creador de la nomenclatura
      FROM nomenclatures n
      LEFT JOIN buildings b            ON n.building_id = b.id
      LEFT JOIN device_types dt        ON n.device_type_id = dt.id
      LEFT JOIN sectors s              ON n.sector_id = s.id
      LEFT JOIN floors f               ON n.floor_id = f.id
      LEFT JOIN nomenclature_states ns ON n.state_id = ns.id
      LEFT JOIN users u                ON n.created_by = u.id -- JOIN agregado
      WHERE 1=1`;
    const params = [];
    let i = 1;

    if (tipo)     { query += ` AND n.device_type_id = $${i++}`;     params.push(tipo); }
    if (edificio) { query += ` AND n.building_id = $${i++}`;        params.push(edificio); }
    if (estado) {
      const stateName = ESTADO_TO_STATE[estado] || estado; // acepta español o el nombre real
      query += ` AND ns.state = $${i++}`;
      params.push(stateName);
    }
    if (search)   {
      query += ` AND (n.generated_code ILIKE $${i} OR b.name ILIKE $${i} OR s.name ILIKE $${i})`;
      params.push(`%${search}%`);
      i++;
    }

    query += ' ORDER BY n.created_at DESC';

    const result = await db.query(query, params);
    res.json(result.rows);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Error al obtener nomenclatures' });
  }
});

// ── POST /api/nomenclatures ─────────────────────────────────
// Guarda el registro definitivamente
router.post('/', auth, async (req, res) => {
  const {
    hostname, tipo, edificio, sector, floor_id, sequential_number,
    usuario_windows, numero_serie, notas
  } = req.body;

  if (!hostname || !tipo || !edificio || !sequential_number)
    return res.status(400).json({ error: 'Faltan campos obligatorios' });

  // Cámara ya reservada en HikCentral cuyo alta acá todavía no se grabó: si
  // el INSERT falla, se anula para no dejar el número tomado.
  let camReservada = null;
  try {
    // Solo el usuario que reservó el hostname puede confirmarlo — evita que
    // otro técnico pise una reserva ajena al guardar.
    const lockKey = `lock:${hostname}`;
    const existingLock = await redis.get(lockKey);
    if (existingLock && JSON.parse(existingLock).userId !== req.user.id)
      return res.status(409).json({ error: 'Hostname reservado por otro usuario' });

    // CAM: primero queda reservado en HikCentral (si mientras tanto alguien
    // tomó el número, responde 409 y no se guarda nada acá).
    const tipoRow = await db.query('SELECT code FROM device_types WHERE id = $1', [tipo]);
    if (TIPOS_DESHABILITADOS.includes(tipoRow.rows[0]?.code))
      return res.status(400).json(TIPO_DESHABILITADO);
    if (tipoRow.rows[0]?.code === 'CAM') {
      const [edif, piso] = await Promise.all([
        db.query('SELECT code FROM buildings WHERE id = $1', [edificio]),
        db.query('SELECT code FROM floors WHERE id = $1', [floor_id || null]),
      ]);
      try {
        await reservarCamara({
          edificio: edif.rows[0]?.code, piso: piso.rows[0]?.code, hostname, creadoPor: req.user.nombre,
        });
      } catch (err) {
        if (!err.status) throw err;
        return res.status(err.status).json({ error: `El panel de Cámaras no reservó ${hostname}: ${err.message}` });
      }
      camReservada = hostname;
    }

    const result = await db.query(
      `INSERT INTO nomenclatures
        (generated_code, building_id, device_type_id, sector_id, floor_id, sequential_number,
         created_by, usuario_windows, numero_serie, notas)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
       RETURNING *`,
      [
        hostname, edificio, tipo, sector || null, floor_id || null, sequential_number,
        req.user.id, usuario_windows || null, numero_serie || null, notas || null
      ]
    );

    camReservada = null;
    await redis.del(lockKey);

    const nomenclature = result.rows[0];

    // Registrar alta en el historial (state 1 = 'generated')
    await db.query(
      `INSERT INTO nomenclature_history (nomenclature_id, state_id, changed_by, change_reason)
       VALUES ($1, $2, $3, $4)`,
      [nomenclature.id, nomenclature.state_id, req.user.id, 'Alta inicial']
    );

    // Registrar en audit_log
    await db.query(
      `INSERT INTO audit_log (nomenclature_id, action_type, performed_by, details)
       VALUES ($1, $2, $3, $4)`,
      [nomenclature.id, 'created', req.user.id, JSON.stringify({ generated_code: hostname })]
    );

    res.status(201).json(nomenclature);
  } catch (err) {
    if (camReservada)
      await anularCamara(camReservada).catch(e => console.warn(`No se pudo anular ${camReservada} en HikCentral:`, e.message));
    if (err.code === '23505')
      return res.status(409).json({ error: 'El código ya existe' });
    console.error(err);
    res.status(500).json({ error: 'Error al guardar nomenclature' });
  }
});

// Tipos cuyo correlativo es global: no depende del edificio, siempre
// continúa la misma secuencia sin importar en qué edificio se genere.
// (CAM no: lo numera HikCentral, ver proximoCam)
const CORRELATIVO_GLOBAL = ['TT', 'LL', 'FID'];

// Tipos cuyo hostname no incluye el código del tipo: comparten un único contador
// por edificio + sector.
const TIPOS_SIN_TIPO_EN_NOMBRE = ['PC', 'NB'];

// ── GET /api/nomenclatures/next ─────────────────────────────
// Próximo número secuencial disponible para tipo+edificio+sector
// (o solo tipo, si el tipo usa correlativo global)
router.get('/next', auth, async (req, res) => {
  const { tipo, edificio, sector } = req.query;
  if (!tipo || !edificio)
    return res.status(400).json({ error: 'tipo y edificio son requeridos' });

  try {
    const tipoRow = await db.query('SELECT code FROM device_types WHERE id = $1', [tipo]);
    if (!tipoRow.rows.length)
      return res.status(400).json({ error: 'Tipo de dispositivo inválido' });
    if (TIPOS_DESHABILITADOS.includes(tipoRow.rows[0].code))
      return res.status(400).json(TIPO_DESHABILITADO);

    if (tipoRow.rows[0].code === 'CAM') {
      try {
        const { next, unreachable } = await proximoCam(edificio);
        return res.json({
          next: pad(next),
          ad_verificado: null,
          aviso_hik: unreachable.length
            ? `No responde ${unreachable.join(', ')}: no se va a poder reservar hasta que vuelva`
            : null,
        });
      } catch (err) {
        if (!err.status) throw err;
        return res.status(err.status).json({ error: err.message });
      }
    }

    let query, params;
    if (CORRELATIVO_GLOBAL.includes(tipoRow.rows[0].code)) {
      query = `SELECT sequential_number FROM nomenclatures
                WHERE device_type_id = $1 AND baja_at IS NULL
                ORDER BY sequential_number ASC`;
      params = [tipo];
    } else if (sector && TIPOS_SIN_TIPO_EN_NOMBRE.includes(tipoRow.rows[0].code)) {
      // PC y NB no llevan el tipo en el hostname (JRP2AUD01), así que comparten
      // contador por Edificio+Sector: si no, una PC y una NB darían el mismo nombre.
      query = `SELECT n.sequential_number FROM nomenclatures n
                JOIN device_types dt ON dt.id = n.device_type_id
                WHERE dt.code = ANY($1) AND n.building_id = $2 AND n.sector_id = $3
                  AND n.baja_at IS NULL
                ORDER BY n.sequential_number ASC`;
      params = [TIPOS_SIN_TIPO_EN_NOMBRE, edificio, sector];
    } else if (sector) {
      // Otros tipos con sector: contador Edificio+Sector+Tipo
      query = `SELECT sequential_number FROM nomenclatures
                WHERE device_type_id = $1 AND building_id = $2 AND sector_id = $3
                  AND baja_at IS NULL
                ORDER BY sequential_number ASC`;
      params = [tipo, edificio, sector];
    } else {
      query = `SELECT sequential_number FROM nomenclatures
                WHERE device_type_id = $1 AND building_id = $2 AND baja_at IS NULL
                ORDER BY sequential_number ASC`;
      params = [tipo, edificio];
    }

    // Las nomenclaturas dadas de baja (baja_at) liberan su número: solo cuentan las activas.
    const result = await db.query(query, params);

    const usedNums = result.rows.map(r => r.sequential_number);

    // Los números ocupados en el AD también cuentan, así no se sugiere un
    // hostname que después el AD rechaza. Si el AD no responde se sigue solo
    // con la base y el front avisa que el número no se pudo verificar.
    // ad_verificado: true / false / null (el tipo no se valida contra el AD)
    let adVerificado = null;
    const tipoCode = tipoRow.rows[0].code;
    if (TIPOS_EN_AD.includes(tipoCode)) {
      try {
        usedNums.push(...await numerosUsadosEnAD(tipoCode, edificio, sector));
        adVerificado = true;
      } catch (err) {
        console.warn('No se pudo consultar el AD para el próximo número:', err.message);
        adVerificado = false;
      }
    }

    const next = nextAvailableNumber(usedNums);

    res.json({ next: pad(next), ad_verificado: adVerificado });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Error al calcular siguiente número' });
  }
});

// ── POST /api/nomenclatures/lock ────────────────────────────
// Reserva un hostname por 3 minutos (Redis). Antes verifica que no exista en
// la base ni, para los tipos que se unen al dominio, en el AD.
router.post('/lock', auth, async (req, res) => {
  const { hostname, tipo } = req.body;
  if (!hostname) return res.status(400).json({ error: 'hostname requerido' });
  if (hostname.length > MAX_HOSTNAME)
    return res.status(400).json({ error: `El hostname tiene ${hostname.length} caracteres: Windows admite hasta ${MAX_HOSTNAME}` });

  const key = `lock:${hostname}`;

  // Una nomenclatura dada de baja libera su hostname: solo bloquean las activas.
  const inDb = await db.query('SELECT id FROM nomenclatures WHERE generated_code = $1 AND baja_at IS NULL', [hostname]);
  if (inDb.rows.length > 0)
    return res.status(409).json({ error: 'Hostname ya existe en la base de datos' });

  // Si no viene el tipo se valida igual (ante la duda, mejor consultar).
  const tipoRow = tipo ? await db.query('SELECT code FROM device_types WHERE id = $1', [tipo]) : { rows: [] };
  const tipoCode = tipoRow.rows[0]?.code;
  if (TIPOS_DESHABILITADOS.includes(tipoCode))
    return res.status(400).json(TIPO_DESHABILITADO);

  // CAM: tiene que ser justo el próximo libre según HikCentral (ahí se ven
  // los NVR y las reservas hechas desde cualquiera de los dos sistemas).
  if (tipoCode === 'CAM') {
    const cam = parseCam(hostname);
    if (!cam)
      return res.status(400).json({ error: 'El hostname de una cámara es CAM + edificio + piso + número (ej. CAMJRP331)' });
    try {
      const estado = await estadoCamaras();
      if (estado.unreachableNvrs?.length)
        return res.status(409).json({ error: `No responde ${estado.unreachableNvrs.join(', ')}: no se puede asegurar que el número esté libre` });
      const b = estado.buildings.find(x => x.code === cam.edificio);
      if (!b)
        return res.status(400).json({ error: `El panel de Cámaras no numera cámaras de ${cam.edificio}` });
      if (b.nextNumber !== cam.numero)
        return res.status(409).json({ error: `${hostname} ya no está libre: el próximo es CAM${cam.edificio}${cam.piso}${pad(b.nextNumber)}` });
    } catch (err) {
      if (!err.status) throw err;
      return res.status(err.status).json({ error: `No se pudo verificar en el panel de Cámaras: ${err.message}` });
    }
  }

  let avisoAD = null;
  if (!tipoCode || TIPOS_EN_AD.includes(tipoCode)) {
    try {
      const enAD = await equipoEnAD(hostname);
      if (enAD) {
        const detalle = [
          enAD.ubicacion,
          !enAD.habilitado && 'deshabilitado',
          enAD.ultimo_login && `último login ${new Date(enAD.ultimo_login).toLocaleDateString('es-AR')}`,
        ].filter(Boolean).join(' · ');
        return res.status(409).json({ error: `${hostname} ya existe en el AD (${detalle})`, en_ad: enAD });
      }
    } catch (err) {
      // DC caído o AD sin configurar: se deja reservar, avisando que no se verificó
      console.warn('No se pudo verificar el hostname en el AD:', err.message);
      avisoAD = err.status
        ? `No se verificó en el AD: ${err.message}`
        : 'No se pudo verificar en el AD (el controlador de dominio no respondió). Revisalo antes de unir el equipo.';
    }
  }

  // SET ... NX es atómico: si dos requests llegan al mismo tiempo para el
  // mismo hostname, solo uno consigue setear la clave (evita que ambos
  // crean tener la reserva bajo carga concurrente).
  const acquired = await redis.set(key, JSON.stringify({
    nombre: req.user.nombre,
    email:  req.user.email,
    userId: req.user.id,
  }), 'EX', LOCK_TTL, 'NX');

  if (!acquired) {
    const ttl  = await redis.ttl(key);
    const data = JSON.parse(await redis.get(key) || '{}');
    return res.status(409).json({
      error:      'Hostname reservado por otro usuario',
      locked_by:  data.nombre,
      expires_in: ttl
    });
  }

  res.json({ ok: true, hostname, expires_in: LOCK_TTL, aviso_ad: avisoAD });
});

// ── DELETE /api/nomenclatures/lock/:hostname ────────────────
// Libera el lock manualmente (solo el dueño de la reserva puede liberarla)
router.delete('/lock/:hostname', auth, async (req, res) => {
  const key = `lock:${req.params.hostname}`;
  const existing = await redis.get(key);
  if (existing && JSON.parse(existing).userId !== req.user.id)
    return res.status(403).json({ error: 'La reserva pertenece a otro usuario' });

  await redis.del(key);
  res.json({ ok: true });
});

// ── PATCH /api/nomenclatures/:id ────────────────────────────
// Cambia el estado (reasignado / baja) de una nomenclature
router.patch('/:id', auth, async (req, res) => {
  const { estado, notas } = req.body;
  const stateName = ESTADO_TO_STATE[estado];
  if (!stateName)
    return res.status(400).json({ error: 'Estado inválido' });

  try {
    const stateRow = await db.query('SELECT id FROM nomenclature_states WHERE state = $1', [stateName]);
    if (!stateRow.rows.length)
      return res.status(400).json({ error: 'Estado no configurado en la base de datos' });
    const stateId = stateRow.rows[0].id;

    // Baja: marca baja_at y libera el número. Cualquier otro estado la reactiva
    // (si mientras tanto el código lo tomó otro equipo, el índice único lo rechaza).
    const result = await db.query(
      `UPDATE nomenclatures
          SET state_id = $1,
              baja_at = CASE WHEN $3 THEN COALESCE(baja_at, CURRENT_TIMESTAMP) ELSE NULL END,
              updated_at = CURRENT_TIMESTAMP
        WHERE id = $2 RETURNING *`,
      [stateId, req.params.id, stateName === 'decommissioned']
    );
    if (!result.rows.length)
      return res.status(404).json({ error: 'Nomenclature no encontrada' });

    await db.query(
      `INSERT INTO nomenclature_history (nomenclature_id, state_id, changed_by, change_reason, notes)
       VALUES ($1, $2, $3, $4, $5)`,
      [req.params.id, stateId, req.user.id, `Cambio de estado a ${estado}`, notas || null]
    );

    await db.query(
      `INSERT INTO audit_log (nomenclature_id, action_type, performed_by, details)
       VALUES ($1, $2, $3, $4)`,
      [req.params.id, 'state_change', req.user.id, JSON.stringify({ estado, notas: notas || null })]
    );

    res.json(result.rows[0]);
  } catch (err) {
    if (err.code === '23505')
      return res.status(409).json({ error: 'No se puede reactivar: ese hostname ya lo usa otro equipo activo' });
    console.error(err);
    res.status(500).json({ error: 'Error al actualizar' });
  }
});

// ── GET /api/nomenclatures/:hostname/events ─────────────────
// Historial de estados de una nomenclature. Como un hostname dado de baja puede
// volver a usarse, el código ya no identifica un único registro: con ?id= se
// pide el historial de ese registro puntual (sin id, el de todos los que usaron el código).
router.get('/:hostname/events', auth, async (req, res) => {
  try {
    const porId = req.query.id !== undefined && req.query.id !== '';
    if (porId && !/^\d+$/.test(String(req.query.id)))
      return res.status(400).json({ error: 'id inválido' });
    const result = await db.query(
      `SELECT h.id, h.changed_at as created_at, h.change_reason as accion,
              h.notes as detalle, u.nombre as tecnico_nombre
       FROM nomenclature_history h
       JOIN nomenclatures n     ON h.nomenclature_id = n.id
       LEFT JOIN users u        ON h.changed_by = u.id
       WHERE n.generated_code = $1${porId ? ' AND n.id = $2' : ''}
       ORDER BY h.changed_at DESC`,
      porId ? [req.params.hostname, req.query.id] : [req.params.hostname]
    );
    res.json(result.rows);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Error al obtener historial' });
  }
});

module.exports = router;