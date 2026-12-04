const fs = require('fs');
const path = require('path');
const dayjs = require('dayjs');
const db = require('../config/db');
const { nextRequestCode } = require('../utils/helpers');
const { refreshOverdueStatuses, generateDueSoonNotifications, checkAvailability } = require('../utils/statusEngine');
const { logAudit, notify } = require('../utils/audit');

const categoryEquipmentImages = {
  Laptops: '/images/equipment-laptop.svg',
  Cameras: '/images/equipment-camera.svg',
  Microphones: '/images/equipment-microphone.svg',
  Projectors: '/images/equipment-projector.svg',
  Speakers: '/images/equipment-speaker.svg',
  'Networking Equipment': '/images/equipment-networking.svg',
  Cables: '/images/equipment-cables.svg',
  Tools: '/images/equipment-tools.svg',
  'Other Equipment': '/images/equipment-other.svg'
};

function getEquipmentImage(equipment) {
  const imageExtensions = ['.jpg', '.jpeg', '.png', '.webp', '.gif'];
  const imagesDirectory = path.join(__dirname, '..', 'public', 'images');
  const equipmentCodes = [equipment.equipment_code, equipment.equipment_code.replace(/-/g, '_')];
  const itemImageFilename = equipmentCodes
    .flatMap((code) => imageExtensions.map((extension) => `${code}${extension}`))
    .find((filename) => fs.existsSync(path.join(imagesDirectory, filename)));

  if (itemImageFilename) return `/images/${itemImageFilename}`;
  if (equipment.image) return equipment.image;

  const categoryImage = categoryEquipmentImages[equipment.category_name];
  return categoryImage && fs.existsSync(path.join(__dirname, '..', 'public', categoryImage.slice(1)))
    ? categoryImage
    : null;
}

function getBorrowListIds(session) {
  const ids = Array.isArray(session.borrowList) ? session.borrowList : [];
  return [...new Set(ids.map(Number).filter((id) => Number.isSafeInteger(id) && id > 0))];
}

async function loadBorrowListItems(ids) {
  if (ids.length === 0) return [];
  const [rows] = await db.query(
    `SELECT e.*, c.name AS category_name
     FROM equipment e LEFT JOIN categories c ON c.id = e.category_id
     WHERE e.id IN (${ids.map(() => '?').join(',')})`,
    ids
  );
  const itemsById = new Map(rows.map((item) => [item.id, item]));
  return ids.map((id) => itemsById.get(id)).filter(Boolean);
}

// ---------------------------------------------------------------------------
// DASHBOARD
// ---------------------------------------------------------------------------
exports.dashboard = async (req, res) => {
  const userId = req.session.user.id;
  await refreshOverdueStatuses();
  await generateDueSoonNotifications();

  const [[stats]] = await db.query(
    `SELECT
       (SELECT COALESCE(SUM(quantity_available),0) FROM equipment WHERE status = 'active') AS available_equipment,
       (SELECT COALESCE(SUM(quantity_total),0) FROM equipment WHERE status = 'active') AS total_equipment,
       (SELECT COUNT(*) FROM borrowings WHERE user_id = ? AND status IN ('active','overdue')) AS active_borrowings,
       (SELECT COUNT(*) FROM requests WHERE user_id = ? AND status IN ('submitted','under_review')) AS pending_requests,
       (SELECT COUNT(*) FROM borrowings WHERE user_id = ? AND status = 'overdue') AS overdue_items,
       (SELECT COALESCE(
          ROUND(
            100.0 * SUM(CASE WHEN return_date IS NOT NULL AND return_date <= due_date THEN 1 ELSE 0 END)
            / NULLIF(SUM(CASE WHEN return_date IS NOT NULL OR due_date < NOW() THEN 1 ELSE 0 END), 0),
            0
          ),
          100
        )
        FROM borrowings WHERE user_id = ?) AS on_time_return_rate`,
    [userId, userId, userId, userId]
  );

  const [upcomingReturns] = await db.query(
    `SELECT b.id, b.due_date, b.status, e.name, e.equipment_code, c.icon
     FROM borrowings b
     JOIN equipment e ON e.id = b.equipment_id
     LEFT JOIN categories c ON c.id = e.category_id
     WHERE b.user_id = ? AND b.status IN ('active','overdue')
     ORDER BY b.due_date ASC LIMIT 5`,
    [userId]
  );

  const [recentRequests] = await db.query(
    `SELECT r.id, r.request_code, r.status, r.created_at, r.date_needed,
            (SELECT GROUP_CONCAT(CONCAT(e.name, ' x ', ri.quantity) ORDER BY ri.id SEPARATOR ', ')
             FROM request_items ri JOIN equipment e ON e.id = ri.equipment_id
             WHERE ri.request_id = r.id) AS equipment_name
     FROM requests r
     WHERE r.user_id = ? ORDER BY r.created_at DESC LIMIT 5`,
    [userId]
  );

  const [popularEquipment] = await db.query(
    `SELECT e.*, c.name AS category_name, c.icon AS category_icon FROM equipment e
     LEFT JOIN categories c ON c.id = e.category_id
     WHERE e.status = 'active'
     ORDER BY e.quantity_available DESC, e.name ASC LIMIT 5`
  );
  popularEquipment.forEach((item) => {
    item.catalogImage = getEquipmentImage(item);
  });

  const [notifications] = await db.query(
    `SELECT * FROM notifications WHERE user_id = ? ORDER BY created_at DESC LIMIT 5`,
    [userId]
  );

  const [[borrowingCount]] = await db.query(
    `SELECT COUNT(*) AS total FROM borrowings WHERE user_id = ?`,
    [userId]
  );

  res.render('student/dashboard', {
    title: 'Dashboard',
    active: 'dashboard',
    stats,
    upcomingReturns,
    recentRequests,
    popularEquipment,
    notifications,
    totalBorrowings: borrowingCount.total
  });
};

// ---------------------------------------------------------------------------
// EQUIPMENT CATALOG
// ---------------------------------------------------------------------------
exports.equipmentCatalog = async (req, res) => {
  const { category, availability, condition, location, q, sort, page: pageParam } = req.query;
  const searchQuery = typeof q === 'string' ? q.trim() : '';
  const hasActiveFilters = Boolean(
    (category && category !== 'all') ||
    (availability && availability !== '') ||
    (condition && condition !== 'all') ||
    (location && location !== 'all')
  );
  const defaultCatalogView = !searchQuery && !availability && !condition && !location && (!category || category === 'all');
  const hasSearched = searchQuery.length > 0 || hasActiveFilters || defaultCatalogView;
  const page = Math.max(parseInt(pageParam) || 1, 1);
  const perPage = defaultCatalogView && page === 1 ? 9999 : 8;

  let where = ['e.status = "active"'];
  const params = [];

  if (category && category !== 'all') {
    where.push('c.name = ?');
    params.push(category);
  }
  if (availability === 'available') where.push('e.quantity_available > 0 AND e.maintenance_status = "Operational"');
  if (availability === 'borrowed') where.push('e.quantity_available < e.quantity_total');
  if (availability === 'maintenance') where.push('e.maintenance_status != "Operational"');
  if (condition && condition !== 'all') {
    where.push('e.condition_status = ?');
    params.push(condition);
  }
  if (location && location !== 'all') {
    where.push('e.location = ?');
    params.push(location);
  }
  if (searchQuery) {
    where.push('(e.name = ? OR e.name LIKE ? OR e.equipment_code = ? OR e.equipment_code LIKE ? OR e.brand_model LIKE ? OR c.name = ? OR c.name LIKE ?)');
    params.push(
      searchQuery,
      `${searchQuery}%`,
      searchQuery,
      `${searchQuery}%`,
      `%${searchQuery}%`,
      searchQuery,
      `${searchQuery}%`
    );
  }

  let orderBy = 'e.quantity_available DESC, e.name ASC';
  if (sort === 'name') orderBy = 'e.name ASC';
  if (sort === 'newest') orderBy = 'e.created_at DESC';

  const whereSql = where.join(' AND ');

  let total = 0;
  let items = [];
  if (hasSearched) {
    const [[countRow]] = await db.query(
      `SELECT COUNT(*) AS total FROM equipment e LEFT JOIN categories c ON c.id = e.category_id WHERE ${whereSql}`,
      params
    );
    total = countRow.total;
    [items] = await db.query(
      `SELECT e.*, c.name AS category_name, c.icon AS category_icon
       FROM equipment e LEFT JOIN categories c ON c.id = e.category_id
       WHERE ${whereSql} ORDER BY ${orderBy} LIMIT ? OFFSET ?`,
      [...params, perPage, (page - 1) * perPage]
    );
  }

  for (const item of items) {
    item.catalogImage = getEquipmentImage(item);
  }

  const [categories] = await db.query(
    `SELECT c.name, c.icon, COUNT(e.id) AS count
     FROM categories c LEFT JOIN equipment e ON e.category_id = c.id AND e.status = 'active'
     GROUP BY c.id ORDER BY c.name ASC`
  );
  const [[{ allCount }]] = await db.query(`SELECT COUNT(*) AS allCount FROM equipment WHERE status = 'active'`);

  const [locations] = await db.query(`SELECT DISTINCT location FROM equipment WHERE status = 'active' ORDER BY location`);

  res.render('student/equipment-catalog', {
    title: 'Equipment Catalog',
    active: ['admin', 'staff'].includes(req.session.user.role) ? 'equipment-catalog' : 'equipment',
    items,
    categories,
    allCount,
    locations,
    hasSearched,
    hasFilters: hasActiveFilters,
    filters: { category: category || 'all', availability: availability || '', condition: condition || 'all', location: location || 'all', q: q || '', sort: sort || 'popular' },
    pagination: { page, perPage, total, totalPages: Math.max(Math.ceil(total / perPage), 1) }
  });
};

// ---------------------------------------------------------------------------
// EQUIPMENT DETAILS
// ---------------------------------------------------------------------------
exports.equipmentDetails = async (req, res) => {
  const [[equipment]] = await db.query(
    `SELECT e.*, c.name AS category_name FROM equipment e
     LEFT JOIN categories c ON c.id = e.category_id WHERE e.id = ?`,
    [req.params.id]
  );
  if (!equipment) {
    req.flash('error', 'Equipment not found.');
    return res.redirect('/equipment');
  }
  equipment.catalogImage = getEquipmentImage(equipment);

  const [history] = await db.query(
    `SELECT b.borrow_date, b.return_date, u.full_name, u.program, b.status
     FROM borrowings b JOIN users u ON u.id = b.user_id
     WHERE b.equipment_id = ? ORDER BY b.borrow_date DESC LIMIT 10`,
    [equipment.id]
  );

  const [currentBorrower] = await db.query(
    `SELECT u.full_name, b.due_date FROM borrowings b JOIN users u ON u.id = b.user_id
     WHERE b.equipment_id = ? AND b.status IN ('active','overdue') LIMIT 1`,
    [equipment.id]
  );

  const [alternatives] = await db.query(
    `SELECT e.id, e.name, e.equipment_code, e.quantity_available, e.image, e.category_id, c.name AS category_name
     FROM equipment e JOIN categories c ON c.id = e.category_id
     WHERE e.category_id = ? AND e.id != ? AND e.status = 'active' AND e.quantity_available > 0 AND e.maintenance_status = 'Operational'
     LIMIT 3`,
    [equipment.category_id, equipment.id]
  );

  alternatives.forEach((item) => {
    item.catalogImage = getEquipmentImage(item);
  });

  res.render('student/equipment-details', {
    title: equipment.name,
    active: ['admin', 'staff'].includes(req.session.user.role)
      ? (req.baseUrl === '/admin' ? 'equipment' : 'equipment-catalog')
      : 'equipment',
    equipment,
    history,
    currentBorrower: currentBorrower[0] || null,
    alternatives,
    isAdmin: req.session.user.role === 'admin'
  });
};

// ---------------------------------------------------------------------------
// BORROW LIST
// ---------------------------------------------------------------------------
exports.borrowList = async (req, res) => {
  const items = await loadBorrowListItems(getBorrowListIds(req.session));
  items.forEach((item) => {
    item.catalogImage = getEquipmentImage(item);
  });
  res.render('student/borrow-list', {
    title: 'Borrow List',
    active: 'borrow-list',
    items
  });
};

exports.addBorrowListItem = async (req, res) => {
  const equipmentId = Number(req.body.equipment_id);
  if (!Number.isSafeInteger(equipmentId) || equipmentId < 1) {
    req.flash('error', 'Choose valid equipment to add.');
    return res.redirect('/equipment');
  }

  const [[equipment]] = await db.query(
    `SELECT id, quantity_available FROM equipment
     WHERE id = ? AND status = 'active' AND maintenance_status = 'Operational'`,
    [equipmentId]
  );
  if (!equipment || equipment.quantity_available < 1) {
    req.flash('error', 'This equipment is not currently available to borrow.');
    return res.redirect('/equipment');
  }

  const ids = getBorrowListIds(req.session);
  if (!ids.includes(equipmentId)) {
    req.session.borrowList = [...ids, equipmentId];
    req.flash('success', 'Equipment added to your borrow list.');
  } else {
    req.flash('success', 'This equipment is already in your borrow list.');
  }
  res.redirect('/borrow-list');
};

exports.removeBorrowListItem = (req, res) => {
  const equipmentId = Number(req.params.equipmentId);
  req.session.borrowList = getBorrowListIds(req.session).filter((id) => id !== equipmentId);
  req.flash('success', 'Equipment removed from your borrow list.');
  res.redirect('/borrow-list');
};

exports.clearBorrowList = (req, res) => {
  req.session.borrowList = [];
  req.flash('success', 'Your borrow list has been cleared.');
  res.redirect('/borrow-list');
};

// ---------------------------------------------------------------------------
// REQUEST EQUIPMENT (multi-step form rendered client-side, single POST)
// ---------------------------------------------------------------------------
exports.newRequestForm = async (req, res) => {
  const requestedEquipmentId = Number(req.query.equipment);
  if (Number.isSafeInteger(requestedEquipmentId) && requestedEquipmentId > 0) {
    const [[equipment]] = await db.query(
      `SELECT id, quantity_available FROM equipment
       WHERE id = ? AND status = 'active' AND maintenance_status = 'Operational'`,
      [requestedEquipmentId]
    );
    if (equipment && equipment.quantity_available > 0) {
      const ids = getBorrowListIds(req.session);
      if (!ids.includes(requestedEquipmentId)) req.session.borrowList = [...ids, requestedEquipmentId];
    }
  }

  const requestItems = await loadBorrowListItems(getBorrowListIds(req.session));
  if (requestItems.length === 0) {
    req.flash('error', 'Add equipment to your borrow list before submitting a request.');
    return res.redirect('/borrow-list');
  }

  res.render('student/request-equipment', {
    title: 'Request Equipment',
    active: 'request',
    requestItems
  });
};

exports.createRequest = async (req, res) => {
  const userId = req.session.user.id;
  const {
    purpose, date_needed, time_needed,
    expected_return_date, expected_return_time, activity_event, department_program
  } = req.body;

  try {
    const ids = getBorrowListIds(req.session);
    const submittedIds = Array.isArray(req.body.equipment_id) ? req.body.equipment_id : [req.body.equipment_id];
    const submittedQuantities = Array.isArray(req.body.quantity) ? req.body.quantity : [req.body.quantity];
    if (ids.length === 0 || submittedIds.length !== ids.length || submittedQuantities.length !== ids.length
      || !date_needed || !expected_return_date || !purpose) {
      req.flash('error', 'Please complete all required fields.');
      return res.redirect('/request-equipment');
    }
    if (!dayjs(date_needed).isValid() || !dayjs(expected_return_date).isValid()) {
      req.flash('error', 'Enter valid borrowing and return dates.');
      return res.redirect('/request-equipment');
    }
    if (dayjs(expected_return_date).isBefore(dayjs(date_needed), 'day')) {
      req.flash('error', 'Return date cannot be before the date needed.');
      return res.redirect('/request-equipment');
    }

    const items = [];
    for (let index = 0; index < ids.length; index += 1) {
      const equipmentId = Number(submittedIds[index]);
      const quantity = Number(submittedQuantities[index]);
      if (equipmentId !== ids[index] || !Number.isSafeInteger(quantity) || quantity < 1) {
        req.flash('error', 'Check the equipment and quantity in your borrow list.');
        return res.redirect('/request-equipment');
      }

      const availability = await checkAvailability(equipmentId, quantity, date_needed, expected_return_date);
      if (!availability.ok) {
        const [[equipment]] = await db.query('SELECT name FROM equipment WHERE id = ?', [equipmentId]);
        req.flash('error', `${equipment ? `${equipment.name}: ` : ''}${availability.reason}`);
        return res.redirect('/request-equipment');
      }
      items.push({ equipment_id: equipmentId, quantity, equipment_name: availability.equipment.name });
    }

    const [[{ maxNum }]] = await db.query(
      `SELECT COALESCE(MAX(CAST(SUBSTRING(request_code, 5) AS UNSIGNED)), 0) AS maxNum FROM requests`
    );
    const requestCode = nextRequestCode(parseInt(maxNum, 10) || 0);
    const supportingDocument = req.file ? `/uploads/documents/${req.file.filename}` : null;
    const connection = await db.getConnection();
    let requestId;
    try {
      await connection.beginTransaction();
      const [result] = await connection.query(
        `INSERT INTO requests
         (request_code, user_id, equipment_id, quantity, purpose, activity_event, department_program,
          date_needed, time_needed, expected_return_date, expected_return_time, supporting_document, status)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'submitted')`,
        [requestCode, userId, items[0].equipment_id, items[0].quantity, purpose, activity_event || null,
          department_program || null, date_needed, time_needed || null,
          expected_return_date, expected_return_time || null, supportingDocument]
      );
      requestId = result.insertId;
      for (const item of items) {
        await connection.query(
          'INSERT INTO request_items (request_id, equipment_id, quantity) VALUES (?, ?, ?)',
          [requestId, item.equipment_id, item.quantity]
        );
      }
      await connection.commit();
    } catch (err) {
      await connection.rollback();
      throw err;
    } finally {
      connection.release();
    }

    req.session.borrowList = [];
    const [requestReviewers] = await db.query(
      "SELECT id FROM users WHERE role IN ('admin', 'staff') AND account_status = 'active'"
    );
    const equipmentNames = items.map((item) => item.equipment_name).join(', ');
    const notificationEquipmentNames = items.slice(0, 2).map((item) => item.equipment_name).join(', ')
      + (items.length > 2 ? ` and ${items.length - 2} more` : '');
    await Promise.all(requestReviewers.map((reviewer) => notify(
      reviewer.id,
      'info',
      'New equipment request',
      `${req.session.user.full_name.slice(0, 60)} requested ${notificationEquipmentNames.slice(0, 100)} (${requestCode}).`,
      requestId
    )));

    await logAudit(userId, `Submitted request ${requestCode}`, 'Requests', `Equipment: ${equipmentNames}`, req);

    req.flash('success', `Request Submitted Successfully — your Request ID is ${requestCode}.`);
    res.redirect(`/requests/${requestId}`);
  } catch (err) {
    console.error(err);
    req.flash('error', 'Something went wrong while submitting your request. Please try again.');
    res.redirect('/request-equipment');
  }
};

// ---------------------------------------------------------------------------
// REQUEST STATUS TRACKER
// ---------------------------------------------------------------------------
exports.requestStatus = async (req, res) => {
  const userId = req.session.user.id;
  const isAdmin = req.session.user.role === 'admin';

  const [[request]] = await db.query(
    `SELECT r.*, e.name AS equipment_name, e.equipment_code, e.image, u.full_name AS borrower_name
     FROM requests r JOIN equipment e ON e.id = r.equipment_id JOIN users u ON u.id = r.user_id
     WHERE r.id = ? ${isAdmin ? '' : 'AND r.user_id = ?'}`,
    isAdmin ? [req.params.id] : [req.params.id, userId]
  );

  if (!request) {
    req.flash('error', 'Request not found.');
    return res.redirect('/my-borrowings');
  }

  const [borrowings] = await db.query(
    'SELECT * FROM borrowings WHERE request_id = ? ORDER BY id',
    [request.id]
  );
  const [requestItems] = await db.query(
    `SELECT ri.*, e.name AS equipment_name, e.equipment_code, e.location
     FROM request_items ri JOIN equipment e ON e.id = ri.equipment_id
     WHERE ri.request_id = ? ORDER BY ri.id`,
    [request.id]
  );

  res.render('student/request-status', {
    title: `Request ${request.request_code}`,
    active: 'request',
    request,
    borrowing: borrowings[0] || null,
    borrowings,
    requestItems
  });
};

// ---------------------------------------------------------------------------
// MY BORROWINGS
// ---------------------------------------------------------------------------
exports.myBorrowings = async (req, res) => {
  const userId = req.session.user.id;
  await refreshOverdueStatuses();
  const tab = req.query.tab || 'active';

  const statusMap = {
    active: ['borrowed'],
    pending: ['submitted', 'under_review'],
    approved: ['ready_for_pickup'],
    returned: ['returned', 'completed'],
    overdue: ['overdue']
  };

  const statuses = statusMap[tab] || statusMap.active;
  const statusFilter = tab === 'overdue'
    ? `AND EXISTS (SELECT 1 FROM borrowings overdue_borrowing
                   WHERE overdue_borrowing.request_id = r.id AND overdue_borrowing.status = 'overdue')`
    : `AND r.status IN (${statuses.map(() => '?').join(',')})`;
  const queryParams = tab === 'overdue' ? [userId] : [userId, ...statuses];
  const [rows] = await db.query(
    `SELECT r.*, e.equipment_code, e.image, c.name AS category_name,
            (SELECT GROUP_CONCAT(CONCAT(item_equipment.name, ' x ', ri.quantity) ORDER BY ri.id SEPARATOR ', ')
             FROM request_items ri JOIN equipment item_equipment ON item_equipment.id = ri.equipment_id
             WHERE ri.request_id = r.id) AS equipment_name,
            (SELECT MIN(b.due_date) FROM borrowings b
             WHERE b.request_id = r.id AND b.status IN ('active','overdue')) AS due_date,
            (SELECT MAX(b.return_date) FROM borrowings b WHERE b.request_id = r.id) AS return_date,
            (SELECT b.status FROM borrowings b
             WHERE b.request_id = r.id AND b.status IN ('active','overdue')
             ORDER BY b.status = 'overdue' DESC, b.due_date ASC LIMIT 1) AS borrow_status
     FROM requests r JOIN equipment e ON e.id = r.equipment_id
     LEFT JOIN categories c ON c.id = e.category_id
     WHERE r.user_id = ? ${statusFilter}
     ORDER BY r.created_at DESC`,
    queryParams
  );
  rows.forEach((row) => {
    row.catalogImage = getEquipmentImage(row);
  });

  const [counts] = await db.query(
    `SELECT
       (SELECT COUNT(*) FROM requests WHERE user_id = ? AND status = 'borrowed') AS active,
       (SELECT COUNT(*) FROM requests WHERE user_id = ? AND status IN ('submitted','under_review')) AS pending,
       (SELECT COUNT(*) FROM requests WHERE user_id = ? AND status = 'ready_for_pickup') AS approved,
       (SELECT COUNT(*) FROM requests WHERE user_id = ? AND status IN ('returned','completed')) AS returned,
       (SELECT COUNT(*) FROM requests r WHERE r.user_id = ? AND EXISTS (
          SELECT 1 FROM borrowings b WHERE b.request_id = r.id AND b.status = 'overdue'
        )) AS overdue`,
    [userId, userId, userId, userId, userId]
  );

  const [upcoming] = await db.query(
    `SELECT b.due_date, e.name FROM borrowings b JOIN equipment e ON e.id = b.equipment_id
     WHERE b.user_id = ? AND b.status IN ('active','overdue') ORDER BY b.due_date ASC LIMIT 3`,
    [userId]
  );

  res.render('student/my-borrowings', {
    title: 'My Borrowings',
    active: 'borrowings',
    rows,
    tab,
    counts: counts[0],
    upcoming
  });
};

// ---------------------------------------------------------------------------
// QR CODE (borrow pickup / return presentation)
// ---------------------------------------------------------------------------
exports.borrowingQr = async (req, res) => {
  const userId = req.session.user.id;
  const isAdmin = ['admin', 'staff'].includes(req.session.user.role);

  const [[request]] = await db.query(
    `SELECT r.*, e.name AS equipment_name, e.equipment_code, e.image, e.location, e.specifications
     FROM requests r JOIN equipment e ON e.id = r.equipment_id
     WHERE r.id = ? ${isAdmin ? '' : 'AND r.user_id = ?'}`,
    isAdmin ? [req.params.requestId] : [req.params.requestId, userId]
  );

  if (!request) {
    req.flash('error', 'Request not found.');
    return res.redirect('/my-borrowings');
  }

  if (!isAdmin && request.status !== 'ready_for_pickup') {
    req.flash('error', 'The pickup QR code is available after your request is approved and ready for pickup.');
    return res.redirect('/my-borrowings');
  }

  const [borrowings] = await db.query(
    'SELECT * FROM borrowings WHERE request_id = ? ORDER BY id',
    [request.id]
  );
  const [requestItems] = await db.query(
    `SELECT ri.*, e.name AS equipment_name, e.equipment_code, e.location
     FROM request_items ri JOIN equipment e ON e.id = ri.equipment_id
     WHERE ri.request_id = ? ORDER BY ri.id`,
    [request.id]
  );

  const qrPayload = JSON.stringify({ type: 'request', code: request.request_code });
  const QRCode = require('qrcode');
  const qrDataUrl = await QRCode.toDataURL(qrPayload, { width: 320, margin: 1, color: { dark: '#174A8B', light: '#FFFFFF' } });

  res.render('student/qr-code', {
    title: 'QR Code',
    active: 'borrowings',
    request,
    borrowing: borrowings[0] || null,
    borrowings,
    requestItems,
    qrDataUrl
  });
};

// ---------------------------------------------------------------------------
// QR SCANNER (staff/admin process transactions; students can look up info)
// ---------------------------------------------------------------------------
exports.qrScannerPage = (req, res) => {
  res.render('student/qr-scanner', {
    title: 'Pickup & Return QR Scanner',
    active: 'scanner',
    canRelease: ['admin', 'staff'].includes(req.session.user.role),
    canReturn: ['admin', 'staff'].includes(req.session.user.role)
  });
};

exports.qrScanLookup = async (req, res) => {
  try {
    const scannedCode = String(req.body.code || '').trim();
    if (!scannedCode) {
      return res.status(400).json({ ok: false, message: 'Scan a pickup QR code or enter a request ID.' });
    }

    let payload;
    try {
      payload = JSON.parse(scannedCode);
    } catch {
      payload = { type: 'request', code: scannedCode };
    }
    if (!payload || !['request', 'pickup_request', 'equipment'].includes(payload.type) || typeof payload.code !== 'string' || !payload.code.trim()) {
      return res.status(400).json({ ok: false, message: 'This QR code is not a valid request or equipment code.' });
    }

    if (payload.type === 'equipment') {
      const [matches] = await db.query(
        `SELECT r.*, b.id AS borrowing_id, b.status AS borrowing_status, b.due_date, ri.quantity AS item_quantity,
                e.name AS equipment_name, e.equipment_code, e.image, e.location,
                u.full_name AS borrower_name, u.role AS borrower_role, u.program, u.id_number, u.email, u.photo
         FROM borrowings b
         JOIN requests r ON r.id = b.request_id
         JOIN request_items ri ON ri.id = b.request_item_id
         JOIN equipment e ON e.id = b.equipment_id
         JOIN users u ON u.id = b.user_id
         WHERE e.equipment_code = ? AND b.status IN ('active', 'overdue')
         ORDER BY b.due_date ASC`,
        [payload.code]
      );

      if (matches.length === 0) {
        return res.json({ ok: false, message: 'No active or overdue borrowing was found for this equipment.' });
      }

      if (req.session.user.role === 'staff' && matches.some((match) => !['borrowed', 'overdue'].includes(match.status))) {
        return res.status(409).json({ ok: false, message: 'Only active or overdue equipment can be returned.' });
      }

      return res.json({
        ok: true,
        action: matches.length === 1 ? 'return' : 'select_return',
        request: matches[0],
        borrowing: matches.length === 1 ? matches[0] : null,
        matches
      });
    }

    const [[request]] = await db.query(
      `SELECT r.*, e.name AS equipment_name, e.equipment_code, e.image, e.location,
              u.full_name AS borrower_name, u.role AS borrower_role, u.program, u.id_number, u.email, u.photo
       FROM requests r
       JOIN equipment e ON e.id = r.equipment_id
       JOIN users u ON u.id = r.user_id
       WHERE r.request_code = ?`,
      [payload.code]
    );

    if (!request) {
      return res.json({ ok: false, message: 'No matching request found for this QR code.' });
    }
    if (req.session.user.role === 'staff' && !['ready_for_pickup', 'borrowed'].includes(request.status)) {
      return res.status(409).json({ ok: false, message: 'Staff can only process approved pickups or active equipment returns.' });
    }

    const [items] = await db.query(
      `SELECT ri.id, ri.quantity, e.name AS equipment_name, e.equipment_code
       FROM request_items ri JOIN equipment e ON e.id = ri.equipment_id
       WHERE ri.request_id = ? ORDER BY ri.id`,
      [request.id]
    );
    const [activeBorrowings] = await db.query(
      `SELECT r.*, b.id AS borrowing_id, b.status AS borrowing_status, b.due_date,
              ri.quantity AS item_quantity, e.name AS equipment_name, e.equipment_code, e.image, e.location,
              u.full_name AS borrower_name, u.role AS borrower_role, u.program, u.id_number, u.email, u.photo
       FROM borrowings b
       JOIN requests r ON r.id = b.request_id
       JOIN request_items ri ON ri.id = b.request_item_id
       JOIN equipment e ON e.id = b.equipment_id
       JOIN users u ON u.id = b.user_id
       WHERE r.id = ? AND b.status IN ('active', 'overdue')
       ORDER BY ri.id`,
      [request.id]
    );

    let action = null;
    if (request.status === 'ready_for_pickup') action = 'release';
    else if (activeBorrowings.length === 1) action = 'return';
    else if (activeBorrowings.length > 1) action = 'select_return';

    res.json({
      ok: true,
      request,
      items,
      borrowing: activeBorrowings.length === 1 ? activeBorrowings[0] : null,
      matches: activeBorrowings,
      action
    });
  } catch (err) {
    console.error(err);
    res.json({ ok: false, message: 'Could not process that code.' });
  }
};

exports.qrScanConfirm = async (req, res) => {
  const { requestId, borrowingId, action, condition, remarks } = req.body;
  const { releaseBorrowing, returnBorrowing } = require('../utils/transactions');

  try {
    if (action === 'release') {
      if (!['admin', 'staff'].includes(req.session.user.role)) {
        return res.status(403).json({ ok: false, message: 'Only staff or administrators can release equipment.' });
      }
      await releaseBorrowing(requestId, req.session.user.id, req);
      return res.json({ ok: true, message: 'Equipment released. Transaction recorded.' });
    }

    if (action === 'return') {
      if (!['admin', 'staff'].includes(req.session.user.role)) {
        return res.status(403).json({ ok: false, message: 'Only staff or administrators can process equipment returns.' });
      }
      let selectedBorrowingId = Number(borrowingId);
      if (!Number.isSafeInteger(selectedBorrowingId) || selectedBorrowingId < 1) {
        const [activeBorrowings] = await db.query(
          "SELECT id FROM borrowings WHERE request_id = ? AND status IN ('active','overdue') ORDER BY id",
          [requestId]
        );
        if (activeBorrowings.length === 0) return res.json({ ok: false, message: 'No active borrowing found for this request.' });
        if (activeBorrowings.length > 1) {
          return res.json({ ok: false, message: 'Scan the equipment QR and select the item being returned.' });
        }
        selectedBorrowingId = activeBorrowings[0].id;
      }
      const result = await returnBorrowing(selectedBorrowingId, req.session.user.id, condition || 'Good', remarks, req);
      return res.json({ ok: true, message: 'Return successfully recorded.', flaggedForMaintenance: result.needsMaintenance });
    }

    return res.json({ ok: false, message: 'Unknown action.' });
  } catch (err) {
    console.error(err);
    return res.json({ ok: false, message: err.message || 'Transaction failed.' });
  }
};

// ---------------------------------------------------------------------------
// NOTIFICATIONS
// ---------------------------------------------------------------------------
exports.notifications = async (req, res) => {
  const userId = req.session.user.id;
  const [items] = await db.query(
    'SELECT * FROM notifications WHERE user_id = ? ORDER BY created_at DESC LIMIT 100',
    [userId]
  );
  res.render('student/notifications', { title: 'Notifications', active: 'notifications', items });
};

exports.markNotificationRead = async (req, res) => {
  await db.query('UPDATE notifications SET is_read = 1 WHERE id = ? AND user_id = ?', [req.params.id, req.session.user.id]);
  res.redirect('back');
};

exports.markNotificationUnread = async (req, res) => {
  await db.query('UPDATE notifications SET is_read = 0 WHERE id = ? AND user_id = ?', [req.params.id, req.session.user.id]);
  res.redirect('back');
};

exports.markAllNotificationsRead = async (req, res) => {
  await db.query('UPDATE notifications SET is_read = 1 WHERE user_id = ?', [req.session.user.id]);
  req.flash('success', 'All notifications marked as read.');
  res.redirect('/notifications');
};

exports.deleteNotification = async (req, res) => {
  await db.query('DELETE FROM notifications WHERE id = ? AND user_id = ?', [req.params.id, req.session.user.id]);
  req.flash('success', 'Notification deleted.');
  res.redirect('/notifications');
};

exports.deleteAllNotifications = async (req, res) => {
  await db.query('DELETE FROM notifications WHERE user_id = ?', [req.session.user.id]);
  req.flash('success', 'All notifications deleted.');
  res.redirect('/notifications');
};

// ---------------------------------------------------------------------------
// BORROWING HISTORY
// ---------------------------------------------------------------------------
exports.borrowingHistory = async (req, res) => {
  const userId = req.session.user.id;
  const { q, from, to, status } = req.query;

  let where = ['r.user_id = ?'];
  const params = [userId];

  if (q) {
    where.push(`(r.request_code LIKE ? OR EXISTS (
      SELECT 1 FROM request_items ri JOIN equipment e ON e.id = ri.equipment_id
      WHERE ri.request_id = r.id AND e.name LIKE ?
    ))`);
    params.push(`%${q}%`, `%${q}%`);
  }
  if (from) { where.push('r.date_needed >= ?'); params.push(from); }
  if (to) { where.push('r.date_needed <= ?'); params.push(to); }
  if (status && status !== 'all') { where.push('r.status = ?'); params.push(status); }

  const [rows] = await db.query(
    `SELECT r.*,
            (SELECT GROUP_CONCAT(CONCAT(e.name, ' x ', ri.quantity) ORDER BY ri.id SEPARATOR ', ')
             FROM request_items ri JOIN equipment e ON e.id = ri.equipment_id
             WHERE ri.request_id = r.id) AS equipment_name,
            (SELECT MIN(b.borrow_date) FROM borrowings b WHERE b.request_id = r.id) AS borrow_date,
            (SELECT MAX(b.return_date) FROM borrowings b WHERE b.request_id = r.id) AS return_date,
            (SELECT MAX(b.condition_after) FROM borrowings b WHERE b.request_id = r.id) AS condition_after
     FROM requests r
     WHERE ${where.join(' AND ')} ORDER BY r.created_at DESC LIMIT 200`,
    params
  );

  res.render('student/borrowing-history', {
    title: 'Borrowing History',
    active: 'history',
    rows,
    filters: { q: q || '', from: from || '', to: to || '', status: status || 'all' }
  });
};

// ---------------------------------------------------------------------------
// PROFILE
// ---------------------------------------------------------------------------
exports.profile = async (req, res) => {
  const userId = req.session.user.id;
  const [[user]] = await db.query('SELECT * FROM users WHERE id = ?', [userId]);

  const [[stats]] = await db.query(
    `SELECT
       (SELECT COUNT(*) FROM borrowings WHERE user_id = ?) AS total_borrowings,
       (SELECT COUNT(*) FROM borrowings WHERE user_id = ? AND status IN ('active','overdue')) AS active_borrowings,
       (SELECT COUNT(*) FROM requests WHERE user_id = ? AND status = 'completed') AS completed_borrowings,
       (SELECT COUNT(*) FROM borrowings
        WHERE user_id = ? AND (
          status = 'overdue' OR (return_date IS NOT NULL AND return_date > due_date)
        )) AS overdue_records`,
    [userId, userId, userId, userId]
  );

  res.render('student/profile', { title: 'My Profile', active: 'profile', profileUser: user, stats });
};

exports.updateProfile = async (req, res) => {
  const userId = req.session.user.id;
  const { full_name, email, contact_number, program, department } = req.body;

  await db.query(
    'UPDATE users SET full_name = ?, email = ?, contact_number = ?, program = ?, department = ? WHERE id = ?',
    [full_name, email, contact_number, program, department, userId]
  );

  if (req.file) {
    await db.query('UPDATE users SET photo = ? WHERE id = ?', [`/uploads/avatars/${req.file.filename}`, userId]);
    req.session.user.photo = `/uploads/avatars/${req.file.filename}`;
  }

  req.session.user.full_name = full_name;
  req.flash('success', 'Profile updated successfully.');
  res.redirect('/profile');
};
