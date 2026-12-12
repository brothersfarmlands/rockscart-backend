-- RocksCart admin management, version 1. Lets the Super Admin remove a product that was created by mistake.
BEGIN;
SET LOCAL search_path = rockscart, public;

-- The API login cannot delete stock history on its own. This owner-run function removes a product together with
-- its stock records only when no order has ever contained it; a product that was sold is kept and can only be switched off.
CREATE FUNCTION delete_unused_product(p_id uuid) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path = rockscart, pg_temp AS $$
BEGIN
  PERFORM 1 FROM products WHERE id = p_id FOR UPDATE;
  IF NOT FOUND THEN RETURN 'not_found'; END IF;
  IF EXISTS (SELECT 1 FROM order_items WHERE product_id = p_id) THEN RETURN 'in_use'; END IF;
  DELETE FROM cart_items WHERE variant_id IN (SELECT id FROM product_variants WHERE product_id = p_id);
  DELETE FROM wishlists WHERE product_id = p_id;
  UPDATE notifications SET stock_alert_id = NULL WHERE stock_alert_id IN (SELECT id FROM low_stock_alerts WHERE product_id = p_id);
  DELETE FROM low_stock_alerts WHERE product_id = p_id;
  DELETE FROM inventory_movements WHERE product_id = p_id;
  DELETE FROM inventory WHERE product_id = p_id;
  DELETE FROM product_images WHERE product_id = p_id;
  DELETE FROM product_variants WHERE product_id = p_id;
  DELETE FROM products WHERE id = p_id;
  RETURN 'deleted';
END $$;
REVOKE ALL ON FUNCTION delete_unused_product(uuid) FROM PUBLIC;
COMMIT;
