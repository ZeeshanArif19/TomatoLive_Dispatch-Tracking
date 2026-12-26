-- Ensure lowering a rider's capacity cannot violate active (OFFERED + ACCEPTED) reservations.

CREATE OR REPLACE FUNCTION enforce_rider_capacity_on_rider_update()
RETURNS TRIGGER AS $$
DECLARE
  v_active_count INTEGER;
BEGIN
  IF NEW.capacity < OLD.capacity THEN
    SELECT COUNT(*) INTO v_active_count
    FROM rider_capacity_reservations
    WHERE rider_id = NEW.id
      AND status IN ('OFFERED', 'ACCEPTED');

    IF v_active_count > NEW.capacity THEN
      RAISE EXCEPTION 'Cannot reduce rider % capacity to % below % active reservations', NEW.id, NEW.capacity, v_active_count
        USING ERRCODE = 'check_violation', CONSTRAINT = 'chk_rider_capacity_exceeded';
    END IF;
  END IF;

  NEW.updated_at = NOW();
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_enforce_rider_capacity_on_rider_update ON riders;
CREATE TRIGGER trg_enforce_rider_capacity_on_rider_update
  BEFORE UPDATE OF capacity
  ON riders
  FOR EACH ROW
  EXECUTE FUNCTION enforce_rider_capacity_on_rider_update();
