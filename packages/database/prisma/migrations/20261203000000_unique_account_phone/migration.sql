BEGIN;
-- Prevent concurrent profile writes while backfilling the shared phone namespace.
LOCK TABLE member_profiles, employee_profiles IN SHARE ROW EXCLUSIVE MODE;

CREATE FUNCTION normalize_account_phone(value text) RETURNS text
LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
  SELECT NULLIF(CASE
    WHEN digits ~ '^0084[0-9]{9}$' THEN '0' || substr(digits, 5)
    WHEN digits ~ '^84[0-9]{9}$' THEN '0' || substr(digits, 3)
    ELSE digits END, '')
  FROM (SELECT regexp_replace(COALESCE(value, ''), '[^0-9]', '', 'g') AS digits) cleaned;
$$;

CREATE INDEX member_profiles_account_phone_idx ON member_profiles (normalize_account_phone(phone));
CREATE INDEX employee_profiles_account_phone_idx ON employee_profiles (normalize_account_phone(phone));

CREATE TABLE account_phone_reservations (
  phone text PRIMARY KEY,
  user_id uuid
);
-- Internal server-owned registry: never expose phone ownership through the Supabase Data API.
ALTER TABLE account_phone_reservations ENABLE ROW LEVEL SECURITY;
-- Preserve existing data. Ambiguous numbers are reserved, never assigned arbitrarily.
INSERT INTO account_phone_reservations (phone, user_id)
SELECT phone, CASE WHEN count(DISTINCT user_id) = 1 THEN min(user_id::text)::uuid ELSE NULL END
FROM (
  SELECT normalize_account_phone(phone) AS phone, user_id FROM member_profiles
  UNION ALL
  SELECT normalize_account_phone(phone) AS phone, user_id FROM employee_profiles
) profiles WHERE phone IS NOT NULL GROUP BY phone;

CREATE FUNCTION reserve_account_phone() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE canonical text; reserved_owner uuid;
BEGIN
  canonical := normalize_account_phone(NEW.phone);
  -- Unrelated updates on legacy duplicates remain possible; new assignments are blocked.
  IF TG_OP = 'UPDATE' THEN
    IF normalize_account_phone(OLD.phone) IS NOT DISTINCT FROM canonical AND OLD.user_id = NEW.user_id THEN
      RETURN NEW;
    END IF;
  END IF;
  IF canonical IS NOT NULL THEN
    INSERT INTO account_phone_reservations (phone, user_id) VALUES (canonical, NEW.user_id)
    ON CONFLICT (phone) DO UPDATE SET user_id = account_phone_reservations.user_id
      WHERE account_phone_reservations.user_id = EXCLUDED.user_id
    RETURNING user_id INTO reserved_owner;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'Phone number already belongs to another account'
        USING ERRCODE = '23505', CONSTRAINT = 'account_phone_reservations_pkey',
              TABLE = 'account_phone_reservations', COLUMN = 'phone';
    END IF;
  END IF;
  NEW.phone := canonical;
  RETURN NEW;
END;
$$;

CREATE FUNCTION release_account_phone() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE canonical text; owners uuid[];
BEGIN
  canonical := normalize_account_phone(OLD.phone);
  IF canonical IS NULL THEN RETURN NULL; END IF;
  IF TG_OP = 'UPDATE' THEN
    IF canonical IS NOT DISTINCT FROM normalize_account_phone(NEW.phone) AND OLD.user_id = NEW.user_id THEN
      RETURN NULL;
    END IF;
  END IF;
  PERFORM 1 FROM account_phone_reservations WHERE phone = canonical FOR UPDATE;
  SELECT array_agg(DISTINCT user_id) INTO owners FROM (
    SELECT user_id FROM member_profiles WHERE normalize_account_phone(phone) = canonical
    UNION ALL
    SELECT user_id FROM employee_profiles WHERE normalize_account_phone(phone) = canonical
  ) remaining;
  IF cardinality(owners) IS NULL THEN
    DELETE FROM account_phone_reservations WHERE phone = canonical;
  ELSE
    UPDATE account_phone_reservations SET user_id = CASE WHEN cardinality(owners) = 1 THEN owners[1] ELSE NULL END
    WHERE phone = canonical;
  END IF;
  RETURN NULL;
END;
$$;

CREATE TRIGGER member_reserve_account_phone BEFORE INSERT OR UPDATE OF phone, user_id
ON member_profiles FOR EACH ROW EXECUTE FUNCTION reserve_account_phone();
CREATE TRIGGER employee_reserve_account_phone BEFORE INSERT OR UPDATE OF phone, user_id
ON employee_profiles FOR EACH ROW EXECUTE FUNCTION reserve_account_phone();
CREATE TRIGGER member_release_account_phone AFTER DELETE OR UPDATE OF phone, user_id
ON member_profiles FOR EACH ROW EXECUTE FUNCTION release_account_phone();
CREATE TRIGGER employee_release_account_phone AFTER DELETE OR UPDATE OF phone, user_id
ON employee_profiles FOR EACH ROW EXECUTE FUNCTION release_account_phone();
COMMIT;
