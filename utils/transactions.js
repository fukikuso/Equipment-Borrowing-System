const dayjs = require('dayjs');
const db = require('../config/db');
const { logAudit } = require('./audit');
const { notify } = require('./audit');
const { checkAvailability } = require('./statusEngine');

function genToken() {
  return `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`.toUpperCase();
}

function summarizeEquipment(items) {
  const names = items.slice(0, 2).map((item) => item.equipment_name).join(', ');
  const remaining = items.length - 2;
  return `${names}${remaining > 0 ? ` and ${remaining} more` : ''}`.slice(0, 130);
}

/** Admin marks a submitted request as being actively reviewed. */
async function markUnderReview(requestId, staffId, req) {
  await db.query('UPDATE requests SET status = "under_review" WHERE id = ? AND status = "submitted"', [requestId]);
  await logAudit(staffId, `Marked request #${requestId} as Under Review`, 'Requests', '', req);
}

/** APPROVE a request: re-validates availability, reserves the equipment, notifies the borrower. */
async function approveRequest(requestId, staffId, req) {
  const [[request]] = await db.query('SELECT * FROM requests WHERE id = ?', [requestId]);
  if (!request) throw new Error('Request not found.');
  if (!['submitted', 'under_review'].includes(request.status)) {
    throw new Error('Only pending requests can be approved.');
  }

  const [items] = await db.query(
    `SELECT ri.*, e.name AS equipment_name
     FROM request_items ri JOIN equipment e ON e.id = ri.equipment_id
     WHERE ri.request_id = ? ORDER BY ri.id`,
    [request.id]
  );
  if (items.length === 0) throw new Error('This request has no equipment items.');

  for (const item of items) {
    const availability = await checkAvailability(
      item.equipment_id,
      item.quantity,
      request.date_needed,
      request.expected_return_date,
      request.id
    );
    if (!availability.ok) throw new Error(`${item.equipment_name}: ${availability.reason}`);
  }

  const now = dayjs().format('YYYY-MM-DD HH:mm:ss');
  const equipmentSummary = summarizeEquipment(items);
  await db.query(
    'UPDATE requests SET status = "ready_for_pickup", reviewed_by = ?, reviewed_at = ?, ready_at = ? WHERE id = ?',
    [staffId, now, now, requestId]
  );

  await notify(
    request.user_id,
    'approved',
    'Request approved',
    `Your request for ${equipmentSummary} has been approved and is ready for pickup.`,
    requestId
  );
  await logAudit(staffId, `Approved request #${request.request_code}`, 'Requests', `Equipment: ${items.map((item) => item.equipment_name).join(', ')}`, req);

  return request;
}

/** REJECT a request with a required reason. */
async function rejectRequest(requestId, staffId, reason, req) {
  const [[request]] = await db.query('SELECT * FROM requests WHERE id = ?', [requestId]);
  if (!request) throw new Error('Request not found.');
  if (!['submitted', 'under_review'].includes(request.status)) {
    throw new Error('Only pending requests can be rejected.');
  }

  await db.query(
    'UPDATE requests SET status = "rejected", rejection_reason = ?, reviewed_by = ?, reviewed_at = NOW() WHERE id = ?',
    [reason, staffId, requestId]
  );

  const [items] = await db.query(
    `SELECT e.name AS equipment_name
     FROM request_items ri JOIN equipment e ON e.id = ri.equipment_id
     WHERE ri.request_id = ? ORDER BY ri.id`,
    [request.id]
  );

  await notify(
    request.user_id,
    'rejected',
    'Request rejected',
    `Your request for ${summarizeEquipment(items)} was rejected: ${reason.slice(0, 80)}`,
    requestId
  );
  await logAudit(staffId, `Rejected request #${request.request_code}`, 'Requests', reason, req);

  return request;
}

/**
 * RELEASE (borrow): staff scans/confirms an approved request. Creates the
 * borrowing record, decrements available stock, and starts the due-date clock.
 */
async function releaseBorrowing(requestId, staffId, req) {
  const [[request]] = await db.query('SELECT * FROM requests WHERE id = ?', [requestId]);
  if (!request) throw new Error('Request not found.');
  if (!['ready_for_pickup'].includes(request.status)) {
    throw new Error('This request is not ready for pickup.');
  }

  const [items] = await db.query(
    `SELECT ri.*, e.name AS equipment_name, e.condition_status, e.quantity_available
     FROM request_items ri JOIN equipment e ON e.id = ri.equipment_id
     WHERE ri.request_id = ? ORDER BY ri.id`,
    [request.id]
  );
  if (items.length === 0) throw new Error('This request has no equipment items.');

  const dueDate = `${request.expected_return_date} ${request.expected_return_time || '17:00:00'}`;
  const connection = await db.getConnection();
  try {
    await connection.beginTransaction();
    const [[lockedRequest]] = await connection.query(
      'SELECT status FROM requests WHERE id = ? FOR UPDATE',
      [request.id]
    );
    if (!lockedRequest || lockedRequest.status !== 'ready_for_pickup') {
      throw new Error('This request is not ready for pickup.');
    }

    for (const item of items) {
      const [[equipment]] = await connection.query(
        'SELECT quantity_available, condition_status FROM equipment WHERE id = ? FOR UPDATE',
        [item.equipment_id]
      );
      if (!equipment || equipment.quantity_available < item.quantity) {
        throw new Error(`Not enough ${item.equipment_name} currently available to release.`);
      }

      await connection.query(
        `INSERT INTO borrowings (request_id, request_item_id, user_id, equipment_id, qr_token, borrow_date, due_date, condition_before, released_by, status)
         VALUES (?, ?, ?, ?, ?, NOW(), ?, ?, ?, 'active')`,
        [request.id, item.id, request.user_id, item.equipment_id, genToken(), dueDate, equipment.condition_status, staffId]
      );
      await connection.query(
        'UPDATE equipment SET quantity_available = quantity_available - ? WHERE id = ?',
        [item.quantity, item.equipment_id]
      );
    }
    await connection.query('UPDATE requests SET status = "borrowed" WHERE id = ?', [request.id]);
    await connection.commit();
  } catch (err) {
    await connection.rollback();
    throw err;
  } finally {
    connection.release();
  }

  const equipmentNames = items.map((item) => item.equipment_name).join(', ');
  await notify(
    request.user_id,
    'info',
    'Equipment released',
    `${summarizeEquipment(items)} has been released to you. Please return it by the due date.`,
    request.id
  );
  await logAudit(staffId, `Released equipment for request #${request.request_code}`, 'Borrowings', `Items: ${equipmentNames}; borrower ID ${request.user_id}`, req);

  return { requestId: request.id };
}

/**
 * RETURN: staff records condition. Good/minor-damage units return to the
 * available pool; damaged/missing units are auto-flagged for maintenance.
 */
async function returnBorrowing(borrowingId, staffId, condition, remarks, req) {
  let borrowing;
  let equipment;
  let request;
  const needsMaintenance = condition === 'Damaged' || condition === 'Missing Parts';
  const connection = await db.getConnection();
  try {
    await connection.beginTransaction();
    [[borrowing]] = await connection.query(
      `SELECT b.*, ri.quantity
       FROM borrowings b JOIN request_items ri ON ri.id = b.request_item_id
       WHERE b.id = ? FOR UPDATE`,
      [borrowingId]
    );
    if (!borrowing) throw new Error('Borrowing record not found.');
    if (!['active', 'overdue'].includes(borrowing.status)) throw new Error('This item has already been returned.');

    [[request]] = await connection.query('SELECT * FROM requests WHERE id = ? FOR UPDATE', [borrowing.request_id]);
    [[equipment]] = await connection.query('SELECT * FROM equipment WHERE id = ? FOR UPDATE', [borrowing.equipment_id]);
    await connection.query(
      `UPDATE borrowings SET return_date = NOW(), condition_after = ?, remarks = ?, received_by = ?, status = 'returned' WHERE id = ?`,
      [condition, remarks || null, staffId, borrowingId]
    );

    const [[{ remainingBorrowings }]] = await connection.query(
      "SELECT COUNT(*) AS remainingBorrowings FROM borrowings WHERE request_id = ? AND status IN ('active','overdue')",
      [borrowing.request_id]
    );
    if (remainingBorrowings === 0) {
      await connection.query('UPDATE requests SET status = "completed" WHERE id = ?', [borrowing.request_id]);
    }

    if (needsMaintenance) {
      await connection.query('UPDATE equipment SET maintenance_status = "Under Maintenance" WHERE id = ?', [equipment.id]);
      await connection.query(
        `INSERT INTO maintenance_logs (equipment_id, problem, reported_by, date_reported, status, notes)
         VALUES (?, ?, ?, CURDATE(), 'Scheduled', ?)`,
        [equipment.id, `Reported as "${condition}" upon return`, staffId, remarks || null]
      );
    } else {
      await connection.query('UPDATE equipment SET quantity_available = quantity_available + ? WHERE id = ?', [borrowing.quantity, equipment.id]);
    }
    await connection.commit();
  } catch (err) {
    await connection.rollback();
    throw err;
  } finally {
    connection.release();
  }

  if (needsMaintenance) {
    const [admins] = await db.query(
      "SELECT id FROM users WHERE role IN ('admin','staff') AND account_status = 'active'"
    );
    await Promise.all(admins.map((admin) => notify(
      admin.id,
      'maintenance',
      'Equipment flagged for maintenance',
      `${equipment.name} was returned as "${condition}" and has been flagged for maintenance.`,
      null
    )));
  }
  await notify(
    borrowing.user_id,
    'returned',
    'Return recorded',
    `Your return of ${equipment.name} has been recorded as "${condition}". Thank you!`,
    borrowing.request_id
  );
  await logAudit(
    staffId,
    `Processed return of ${equipment.name} for request #${request.request_code}`,
    'Returns',
    `Condition: ${condition}${needsMaintenance ? ' — flagged for maintenance' : ''}`,
    req
  );

  return { needsMaintenance };
}

module.exports = { markUnderReview, approveRequest, rejectRequest, releaseBorrowing, returnBorrowing, genToken };
