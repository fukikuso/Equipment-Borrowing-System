CREATE TABLE IF NOT EXISTS request_items (
  id INT AUTO_INCREMENT PRIMARY KEY,
  request_id INT NOT NULL,
  equipment_id INT NOT NULL,
  quantity INT NOT NULL DEFAULT 1,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uq_request_items_request_equipment (request_id, equipment_id),
  KEY idx_request_items_equipment (equipment_id),
  CONSTRAINT fk_request_items_request
    FOREIGN KEY (request_id) REFERENCES requests(id) ON DELETE CASCADE,
  CONSTRAINT fk_request_items_equipment
    FOREIGN KEY (equipment_id) REFERENCES equipment(id) ON DELETE CASCADE
) ENGINE=InnoDB;

INSERT INTO request_items (request_id, equipment_id, quantity)
SELECT id, equipment_id, quantity
FROM requests
ON DUPLICATE KEY UPDATE quantity = VALUES(quantity);

ALTER TABLE borrowings
  DROP FOREIGN KEY borrowings_ibfk_1;

ALTER TABLE borrowings
  DROP INDEX request_id;

ALTER TABLE borrowings
  ADD COLUMN request_item_id INT NULL AFTER request_id;

UPDATE borrowings b
JOIN request_items ri
  ON ri.request_id = b.request_id
 AND ri.equipment_id = b.equipment_id
SET b.request_item_id = ri.id;

ALTER TABLE borrowings
  MODIFY COLUMN request_item_id INT NOT NULL;

ALTER TABLE borrowings
  ADD INDEX idx_borrowings_request_id (request_id);

ALTER TABLE borrowings
  ADD UNIQUE INDEX uq_borrowings_request_item_id (request_item_id);

ALTER TABLE borrowings
  ADD CONSTRAINT fk_borrowings_request
    FOREIGN KEY (request_id) REFERENCES requests(id) ON DELETE CASCADE;

ALTER TABLE borrowings
  ADD CONSTRAINT fk_borrowings_request_item
    FOREIGN KEY (request_item_id) REFERENCES request_items(id) ON DELETE CASCADE;
