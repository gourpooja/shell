-- UDM-BOT: remembers the UDM item description and consignee code(s) for a sub-item
ALTER TABLE sanction_sub_item ADD COLUMN IF NOT EXISTS udm_po_desc text;
ALTER TABLE sanction_sub_item ADD COLUMN IF NOT EXISTS udm_consignee text;
NOTIFY pgrst, 'reload schema';
-- optional, only if you ran the first version: ALTER TABLE sanction_sub_item DROP COLUMN IF EXISTS udm_po_sl;
